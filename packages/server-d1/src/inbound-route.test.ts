import { fileURLToPath } from 'node:url'
import { BASE, bundleWorker, startWorkerd, type Bundle, type Workerd } from '@vibase/auth/test'
import { MIGRATIONS } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { seedAgent } from '@vibase/storage-d1/test/seed'
import { unstable_readConfig } from 'wrangler'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// [[API1096]] D7, D15, D16: `/in/*` in the REAL Worker module, in workerd (Miniflare), with the `INBOUND_LIMITER` binding read from the REAL wrangler.jsonc.
const ENTRY = fileURLToPath(new URL('./worker.ts', import.meta.url))
const CONFIG = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url))
const SEEDED_AT = '2026-12-20T09:00:00.000Z'
const UNKNOWN = (n: number) => `inb_${String(n).padStart(26, 'a')}`

const config = unstable_readConfig({ config: CONFIG }) as unknown as {
  ratelimits?: Array<{ name: string; namespace_id: string; simple: { limit: number; period: number } }>
}
const ratelimits = Object.fromEntries(
  (config.ratelimits ?? []).map((r) => [r.name, { namespace_id: r.namespace_id, simple: r.simple }]),
)

let bundle: Bundle
const open: Workerd[] = []
beforeAll(async () => {
  bundle = await bundleWorker(ENTRY)
}, 120_000)
afterAll(async () => {
  await Promise.all(open.map((w) => w.dispose()))
  bundle?.dispose()
})

async function start(o: { paired?: boolean; behind?: boolean; limits?: boolean } = {}): Promise<Workerd> {
  const w = await startWorkerd({
    bundle,
    paired: o.paired ?? true,
    bindings: { AUTH_PROVIDER: '' },
    extra: {
      r2Buckets: { BODIES: `bodies-${crypto.randomUUID()}` },
      ...(o.limits === false ? {} : { ratelimits }),
    },
  })
  open.push(w)
  await createMigrationTracker(w.d1)
  await recordMigrations(w.d1, MIGRATIONS.map((m) => m.name).slice(0, o.behind ? -1 : undefined))
  return w
}

let n = 0
/** An endpoint of scheme none of its own, with its managed agent: the row the Worker's lookup finds. */
async function seedEndpoint(w: Workerd): Promise<string> {
  n++
  const id = `0190b2c4-0000-7000-8000-0000001${String(n).padStart(5, '0')}`
  const publicId = `inb_${String(n).padStart(26, 'b')}`
  await seedAgent(w.d1, { id, createdBy: id, name: `Inbound ${n}` })
  await w.d1
    .prepare(
      `insert into inbound_endpoints (id, name, public_id, scheme, agent_id, created_by, created_at, updated_at) values (?, ?, ?, 'none', ?, ?, ?, ?)`,
    )
    .bind(id, `ep-${n}`, publicId, id, id, SEEDED_AT, SEEDED_AT)
    .run()
  return publicId
}

const send = (
  w: Workerd,
  path: string,
  o: { method?: string; body?: string; headers?: Record<string, string> } = {},
) => {
  const method = o.method ?? 'POST'
  return w.mf.dispatchFetch(BASE + path, {
    method,
    headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...o.headers },
    ...(method === 'POST' ? { body: o.body ?? '{"ok":true}' } : {}),
  }) as unknown as Promise<Response>
}
const codeOf = async (r: Response) => ((await r.json()) as any).error?.code

describe('1. the route in the composed Worker (D7)', () => {
  let w: Workerd
  let id: string
  beforeAll(async () => {
    w = await start()
    id = await seedEndpoint(w)
  }, 60_000)

  it('a POST with no credential reaches the handler: it stores the receipt and answers 202 { id }, with no CORS header', async () => {
    const res = await send(w, `/in/${id}`, { body: '{"hello":"workerd"}' })
    expect(res.status).toBe(202)
    const out = (await res.json()) as { id: string }
    expect(Object.keys(out)).toEqual(['id'])
    expect([...res.headers.keys()].filter((h) => h.startsWith('access-control-'))).toEqual([])
    expect(await w.rows('select id, endpoint, verified, content_type, size_bytes from inbound_webhooks')).toEqual([
      {
        id: out.id,
        endpoint: expect.stringMatching(/^ep-/),
        verified: 0,
        content_type: 'application/json',
        size_bytes: 19,
      },
    ])
    expect(await w.rows("select count(*) as n from events where type = 'inbound_webhook.received'")).toEqual([{ n: 1 }])
  })

  it("an unknown id is the handler's own 404 not_found, not the app's 401", async () => {
    const res = await send(w, `/in/${UNKNOWN(1)}`)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'not found' } })
  })

  it('other methods are the handler 405 with Allow: POST', async () => {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await send(w, `/in/${id}`, { method })
      expect([method, res.status, res.headers.get('allow'), await codeOf(res)]).toEqual([
        method,
        405,
        'POST',
        'method_not_allowed',
      ])
    }
  })

  it.each(['/in', '/in/', '/in/a/b', '/in/a/'])('%s is the Worker no-route 404', async (path) => {
    const res = await send(w, path)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'no such route' } })
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('/inbound and /index are not the route', async () => {
    for (const path of ['/inbound/x', '/index']) expect((await send(w, path)).status).not.toBe(202)
  })
})

describe('the gates come first (D7)', () => {
  it('migrations behind: 503 migrations_pending, no limiter reached', async () => {
    const w = await start({ behind: true })
    for (let i = 0; i < 3; i++) {
      const res = await send(w, `/in/${UNKNOWN(2)}`)
      expect([res.status, await codeOf(res)]).toEqual([503, 'migrations_pending'])
    }
    expect((await send(w, '/in/a/b')).status).toBe(503)
  }, 60_000)

  it('no deployment marker: 503 not_initialised, and /in and deeper paths too', async () => {
    const w = await start({ paired: false })
    for (const path of [`/in/${UNKNOWN(3)}`, '/in', '/in/a/b']) {
      const res = await send(w, path)
      expect([path, res.status, await codeOf(res)]).toEqual([path, 503, 'not_initialised'])
    }
    expect(
      [...(await send(w, `/in/${UNKNOWN(3)}`)).headers.keys()].filter((h) => h.startsWith('access-control-')),
    ).toEqual([])
  }, 60_000)
})

describe('7. the INBOUND_LIMITER binding, live from the real wrangler.jsonc (D16)', () => {
  it('the config declares it, 600 per 60 s', () => {
    expect(ratelimits.INBOUND_LIMITER?.simple).toEqual({ limit: 600, period: 60 })
  })

  it('the 601st request in a window to one id answers 429 with Retry-After: 60, even for an unknown id; another id is unaffected', async () => {
    const w = await start()
    const period = ratelimits.INBOUND_LIMITER!.simple.period * 1000
    const window = () => Math.floor(Date.now() / period)
    for (let attempt = 1; attempt <= 3; attempt++) {
      const own = UNKNOWN(100 + attempt)
      const started = window()
      const seen: number[] = []
      for (let i = 0; i < 601; i++) seen.push((await send(w, `/in/${own}`)).status)
      const last = await send(w, `/in/${own}`)
      if (window() !== started) continue
      expect(seen.slice(0, 600).every((s) => s === 404)).toBe(true)
      expect(seen[600]).toBe(429)
      expect(last.status).toBe(429)
      expect(last.headers.get('retry-after')).toBe('60')
      expect(await codeOf(last)).toBe('rate_limited')
      expect([...last.headers.keys()].filter((h) => h.startsWith('access-control-'))).toEqual([])
      expect((await send(w, `/in/${UNKNOWN(200 + attempt)}`)).status).toBe(404)
      return
    }
    throw new Error('no run fell inside one rate-limit window')
  }, 120_000)

  it('without the binding there is no limit', async () => {
    const w = await start({ limits: false })
    const own = UNKNOWN(300)
    for (let i = 0; i < 620; i++) {
      const res = await send(w, `/in/${own}`)
      if (res.status !== 404) throw new Error(`request ${i + 1} answered ${res.status}`)
    }
  }, 120_000)
})
