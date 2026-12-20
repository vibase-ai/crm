import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { GH, countingLimiter, hmacHex, openIngressKit, T0, type IngressKit } from '../test/ingress-kit.js'
import { receiptKeys } from './receipts.js'

// [[API1096]] groups 2 and 4 to 8: `handleInboundIngress` against the real D1 engine, the real write program and the sealed secret store, with an in-memory object store (D7, D9, D10, D11, D15, D16, D35).
let t: IngressKit
beforeAll(async () => {
  t = await openIngressKit()
})
afterAll(() => t.close())
beforeEach(() => t.reset())
afterEach(() => {
  expect(t.cors, 'the ingress sets no access-control header on any answer').toEqual([])
})

const HOUR = 3_600_000
/** The engine's binding whose mutating units fail (the lookup, a read, still runs). */
const failingWrites = () => {
  const real = t.k.e.binding as any
  return {
    ...real,
    runtime: {
      ...real.runtime,
      execute: (identity: unknown, op: { mutates: boolean }) =>
        op.mutates ? Promise.reject(new Error('d1 down')) : real.runtime.execute(identity, op),
    },
  }
}
const UNKNOWN = `inb_${'a'.repeat(26)}`
const body = async (r: Response) => ({
  status: r.status,
  json: (await r
    .clone()
    .json()
    .catch(() => null)) as any,
})
const code = async (r: Response) => [
  r.status,
  (
    await r
      .clone()
      .json()
      .catch(() => null)
  )?.error?.code,
]
const open = (name = 'open') => t.endpoint({ name, scheme: 'none' }).then((x) => x.ep)
const received = async () => (await t.k.e.events()).filter((e: any) => e.type === 'inbound_webhook.received')
const nothingStored = async () => {
  expect(await t.keys()).toEqual([])
  expect(await t.receipts()).toEqual([])
  expect(await received()).toEqual([])
}
const content = (id: string) =>
  t.k.owner('GET', `/api/v1/inbound-webhooks/${id}/content`, undefined, ['inbound_webhooks:read'])
const deleteEndpoint = (id: string) => t.k.owner('DELETE', `/meta/v1/inbound-endpoints/one?id=${id}`)

describe('2. lookup and D35 at the door', () => {
  it('an unknown public id and a deleted endpoint answer exactly 404 not_found and write nothing', async () => {
    const ep = await open()
    expect(await code(await t.post(UNKNOWN))).toEqual([404, 'not_found'])
    expect(await code(await t.post('whatever'))).toEqual([404, 'not_found'])
    expect((await deleteEndpoint(ep.id)).status).toBe(204)
    expect(await code(await t.post(ep.public_id))).toEqual([404, 'not_found'])
    await nothingStored()
  })

  it("the write program's own refusal (a delete racing the request) reaches the caller as the same 404 not_found, the two objects removed", async () => {
    const ep = await open()
    let deleted = false
    const objects = {
      ...t.objects,
      put: async (...a: Parameters<typeof t.objects.put>) => {
        if (!deleted) {
          deleted = true
          expect((await deleteEndpoint(ep.id)).status).toBe(204)
        }
        return t.objects.put(...a)
      },
    }
    expect(await code(await t.post(ep.public_id, { ports: { objects } }))).toEqual([404, 'not_found'])
    expect(deleted).toBe(true)
    await nothingStored()
  })

  it('a previous public id is accepted before previous_public_id_until and 404 after; its receipt names the endpoint; the new id works throughout', async () => {
    const ep = await open()
    const rotated = await t.k.owner('POST', `/meta/v1/inbound-endpoints/one/rotate-url?id=${ep.id}`)
    expect(rotated.status).toBe(200)
    const fresh = rotated.body.public_id
    expect(fresh).not.toBe(ep.public_id)
    t.clock.now = T0 + 23 * HOUR
    const viaOld = await t.post(ep.public_id)
    expect(viaOld.status).toBe(202)
    const rows = await t.receipts()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ endpoint_id: ep.id, endpoint: 'open' })
    t.clock.now = T0 + 25 * HOUR
    expect(await code(await t.post(ep.public_id))).toEqual([404, 'not_found'])
    expect((await t.post(fresh)).status).toBe(202)
    expect(await t.receipts()).toHaveLength(2)
  })

  it('an endpoint of scheme integration answers 503 integration_unavailable and writes nothing', async () => {
    const ep = await open('conn')
    await t.k.e
      .d1!.prepare("update inbound_endpoints set scheme = 'integration', integration = 'tally' where id = ?")
      .bind(ep.id)
      .run()
    expect(await code(await t.post(ep.public_id))).toEqual([503, 'integration_unavailable'])
    await nothingStored()
  })

  it('other methods answer 405 method_not_allowed with Allow: POST, for a known and an unknown id', async () => {
    const ep = await open()
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
      for (const id of [ep.public_id, UNKNOWN]) {
        const r = await t.post(id, { method, body: null })
        expect([method, r.status, r.headers.get('allow')]).toEqual([method, 405, 'POST'])
        if (method !== 'HEAD') expect((await r.json()).error.code).toBe('method_not_allowed')
      }
    }
    await nothingStored()
  })
})

describe('4. body and type limits (D15)', () => {
  const MAX = 1024 * 1024

  it('413 by Content-Length, and for a body without one that grows past 1 MiB while read; a body of exactly 1 MiB is accepted', async () => {
    const ep = await open()
    const big = new Uint8Array(MAX + 1).fill(97)
    expect(
      await code(await t.post(ep.public_id, { body: 'x', headers: { 'content-length': String(MAX + 1) } })),
    ).toEqual([413, 'payload_too_large'])
    expect(await code(await t.post(ep.public_id, { body: big, stream: true, contentType: 'text/plain' }))).toEqual([
      413,
      'payload_too_large',
    ])
    expect(await code(await t.post(ep.public_id, { body: big, contentType: 'text/plain' }))).toEqual([
      413,
      'payload_too_large',
    ])
    await nothingStored()
    const exact = await t.post(ep.public_id, { body: new Uint8Array(MAX).fill(97), contentType: 'text/plain' })
    expect(exact.status).toBe(202)
  })

  it('415 for any other type and for none; each accepted type is stored as sent', async () => {
    const ep = await open()
    for (const contentType of [
      'text/html',
      'application/xml',
      'multipart/form-data; boundary=x',
      'application/octet-stream',
      'image/png',
      null,
    ]) {
      expect(await code(await t.post(ep.public_id, { contentType })), String(contentType)).toEqual([
        415,
        'unsupported_media_type',
      ])
    }
    await nothingStored()
    const accepted: Array<[string, string]> = [
      ['application/json', '{"a":1}'],
      ['application/json; charset=utf-8', '{"a":1}'],
      ['Application/Vnd.Api+JSON', '{"a":1}'],
      ['application/x-www-form-urlencoded', 'a=1&b=2'],
      ['text/plain', 'hello'],
      ['text/plain; charset=utf-8', 'hello'],
    ]
    for (const [contentType, b] of accepted)
      expect((await t.post(ep.public_id, { body: b, contentType })).status, contentType).toBe(202)
    expect((await t.receipts()).map((r) => r.content_type)).toEqual(accepted.map(([c]) => c))
  })

  it('400 invalid_body for JSON that does not parse, on a correctly signed request and under none; nothing is stored', async () => {
    const signed = await t.endpoint(GH)
    const broken = '{"a": '
    const sig = { 'X-Hub-Signature-256': `sha256=${hmacHex(signed.secret!, broken)}` }
    for (const contentType of ['application/json', 'application/ld+json']) {
      expect(
        await code(await t.post(signed.ep.public_id, { body: broken, contentType, headers: sig })),
        contentType,
      ).toEqual([400, 'invalid_body'])
    }
    expect(
      await code(
        await t.post(signed.ep.public_id, {
          body: '',
          headers: { 'X-Hub-Signature-256': `sha256=${hmacHex(signed.secret!, '')}` },
        }),
      ),
    ).toEqual([400, 'invalid_body'])
    const free = await open()
    expect(await code(await t.post(free.public_id, { body: broken }))).toEqual([400, 'invalid_body'])
    await nothingStored()
  })

  it('an unsigned-but-wrong request with an unparsable body answers 401, not 400 (verification first)', async () => {
    const signed = await t.endpoint(GH)
    const r = await t.post(signed.ep.public_id, {
      body: '{"a": ',
      headers: { 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64) },
    })
    expect(await code(r)).toEqual([401, 'invalid_signature'])
    await nothingStored()
  })

  it('a 401 carries no detail beyond its code', async () => {
    const signed = await t.endpoint(GH)
    const r = await t.post(signed.ep.public_id, { headers: {} })
    expect(await r.json()).toEqual({ error: { code: 'invalid_signature', message: 'invalid signature' } })
  })
})

describe('5. recording (D10, D11; invariant 6)', () => {
  it('202 { id }: the row, the event (actor: the endpoint agent) and content read back the body byte-exact and the headers', async () => {
    const { ep, secret } = await t.endpoint({ ...GH, name: 'gh2' })
    const text = '{ "name": "Zoë", "emoji": "日本語 ✓" }\n'
    const sent = {
      'X-Hub-Signature-256': `sha256=${hmacHex(secret!, text)}`,
      'X-GitHub-Delivery': 'delivery-1',
      'x-github-event': 'push',
      'User-Agent': 'GitHub-Hookshot/1',
    }
    const r = await t.post(ep.public_id, { body: text, headers: sent })
    const out = await body(r)
    expect(out.status).toBe(202)
    expect(Object.keys(out.json)).toEqual(['id'])
    const id = out.json.id as string
    const rows = await t.receipts()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id,
      endpoint_id: ep.id,
      endpoint: 'gh2',
      verified: 1,
      provider_event_id: 'delivery-1',
      content_type: 'application/json',
      size_bytes: new TextEncoder().encode(text).byteLength,
    })
    const evs = await received()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ resource_id: id, actor_id: ep.id })
    const keys = receiptKeys(t.k.e.organizationId, ep.id, id)
    expect(rows[0]!.storage_key).toBe(keys.prefix)
    expect((await t.keys()).sort()).toEqual([keys.body, keys.headers].sort())
    const stored = await t.objects.get(keys.body)
    expect(new TextDecoder().decode(new Uint8Array(await new Response(stored!.body).arrayBuffer()))).toBe(text)
    const c = await content(id)
    expect(c.status, c.text).toBe(200)
    expect(c.body.body).toBe(text)
    expect(c.body.content_type).toBe('application/json')
    expect(c.body.headers).toMatchObject({
      'x-github-event': 'push',
      'user-agent': 'GitHub-Hookshot/1',
      'x-github-delivery': 'delivery-1',
    })
  })

  it('authorization, cookie and proxy-authorization are not stored, in any letter case; other headers are', async () => {
    const ep = await open()
    const r = await t.post(ep.public_id, {
      headers: {
        Authorization: 'Bearer sekret-token',
        COOKIE: 'sid=sekret-cookie',
        'Proxy-Authorization': 'Basic sekret-proxy',
        'x-keep': 'kept',
        'X-Other': 'also',
      },
    })
    const id = (await r.json()).id as string
    const c = await content(id)
    expect(Object.keys(c.body.headers).filter((h) => /^(authorization|cookie|proxy-authorization)$/i.test(h))).toEqual(
      [],
    )
    expect(c.body.headers).toMatchObject({ 'x-keep': 'kept', 'x-other': 'also' })
    const raw = await t.objects.get(receiptKeys(t.k.e.organizationId, ep.id, id).headers)
    expect(await new Response(raw!.body).text()).not.toMatch(/sekret/i)
  })

  it('content_type and size_bytes are as sent, for a form body too', async () => {
    const ep = await open()
    await t.post(ep.public_id, {
      body: 'a=1&b=%C3%A9',
      contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
    })
    expect((await t.receipts())[0]).toMatchObject({
      content_type: 'application/x-www-form-urlencoded; charset=UTF-8',
      size_bytes: 12,
      verified: 0,
    })
  })

  it('a failed row write answers 500, deletes the two objects and leaves no row', async () => {
    const ep = await open()
    const r = await t.post(ep.public_id, { ports: { binding: failingWrites() } })
    expect(r.status).toBe(500)
    expect(await t.keys()).toEqual([])
  })
})

describe('6. event id and dedupe (D9, D10)', () => {
  const idOf = async () => (await t.receipts()).map((r) => r.provider_event_id)

  it('the id comes from a header, a top-level field, a dotted field and, for standard_webhooks, webhook-id by default', async () => {
    const h = await t.endpoint({ name: 'byheader', scheme: 'none', event_id_header: 'X-Event' })
    const f = await t.endpoint({ name: 'byfield', scheme: 'none', event_id_field: 'id' })
    const d = await t.endpoint({ name: 'bydot', scheme: 'none', event_id_field: 'data.event.id' })
    await t.post(h.ep.public_id, { headers: { 'x-event': 'e-header' } })
    await t.post(f.ep.public_id, { body: '{"id":"e-top","x":1}' })
    await t.post(d.ep.public_id, { body: '{"data":{"event":{"id":"e-dot"}}}' })
    await t.post(f.ep.public_id, { body: '{"id":7}' })
    const got = (await t.receipts()).map((r) => `${r.endpoint}:${r.provider_event_id}`).sort()
    expect(got).toEqual(['bydot:e-dot', 'byfield:7', 'byfield:e-top', 'byheader:e-header'])
  })

  it('a JSON number is an id only when it is a safe integer: 9007199254740993 and 1.5 are missing (null, logged), so two large ids never collapse', async () => {
    const f = await t.endpoint({ name: 'bynum', scheme: 'none', event_id_field: 'data.id' })
    await t.post(f.ep.public_id, { body: '{"data":{"id":42}}' })
    await t.post(f.ep.public_id, { body: '{"data":{"id":9007199254740993}}' })
    await t.post(f.ep.public_id, { body: '{"data":{"id":9007199254740995}}' })
    await t.post(f.ep.public_id, { body: '{"data":{"id":1.5}}' })
    expect(await idOf()).toEqual(['42', null, null, null])
    expect(t.lines.filter((l) => /event_id_missing/.test(l))).toHaveLength(3)
  })

  it('a missing declared id, and a field declared on a form-encoded body, store provider_event_id null and log one line each naming the endpoint', async () => {
    const h = await t.endpoint({ name: 'byheader', scheme: 'none', event_id_header: 'X-Event' })
    const f = await t.endpoint({ name: 'byfield', scheme: 'none', event_id_field: 'id' })
    await t.post(h.ep.public_id)
    await t.post(f.ep.public_id, { body: '{"other":1}' })
    await t.post(f.ep.public_id, { body: 'id=abc', contentType: 'application/x-www-form-urlencoded' })
    expect(await idOf()).toEqual([null, null, null])
    const missing = t.lines.filter((l) => /event_id_missing/.test(l))
    expect(missing).toHaveLength(3)
    expect(missing[0]).toContain('[inbound:byheader]')
    expect(missing[1]).toContain('[inbound:byfield]')
    expect(missing[2]).toContain('[inbound:byfield]')
  })

  it('a second request with the same id answers 200 { duplicate: true }, leaves one row and one event, and its two objects are gone', async () => {
    const f = await t.endpoint({ name: 'dup', scheme: 'none', event_id_header: 'X-Event' })
    const first = await t.post(f.ep.public_id, { headers: { 'x-event': 'same' }, body: '{"n":1}' })
    expect(first.status).toBe(202)
    const before = (await t.keys()).sort()
    expect(before).toHaveLength(2)
    const second = await t.post(f.ep.public_id, { headers: { 'x-event': 'same' }, body: '{"n":2}' })
    expect(await body(second)).toEqual({ status: 200, json: { duplicate: true } })
    expect(await t.receipts()).toHaveLength(1)
    expect(await received()).toHaveLength(1)
    expect((await t.keys()).sort()).toEqual(before)
    // another endpoint with the same provider id is a separate receipt
    const other = await t.endpoint({ name: 'dup2', scheme: 'none', event_id_header: 'X-Event' })
    expect((await t.post(other.ep.public_id, { headers: { 'x-event': 'same' } })).status).toBe(202)
  })

  it('two requests without an id both land', async () => {
    const ep = await open()
    expect((await t.post(ep.public_id)).status).toBe(202)
    expect((await t.post(ep.public_id)).status).toBe(202)
    expect(await t.receipts()).toHaveLength(2)
    expect(await received()).toHaveLength(2)
  })
})

describe('7. rate limit (D16)', () => {
  it('the request past the limit answers 429 with Retry-After: 60, keyed by public_id; another endpoint is unaffected', async () => {
    const limiter = countingLimiter(2)
    const a = await open('a')
    const b = await open('b')
    const go = (id: string) => t.post(id, { ports: { limiter } })
    expect([(await go(a.public_id)).status, (await go(a.public_id)).status]).toEqual([202, 202])
    const limited = await go(a.public_id)
    expect(await code(limited)).toEqual([429, 'rate_limited'])
    expect(limited.headers.get('retry-after')).toBe('60')
    expect((await go(b.public_id)).status).toBe(202)
    expect(limiter.keys).toEqual([a.public_id, a.public_id, a.public_id, b.public_id])
  })

  it('an unknown id past the limit answers 429, not 404: the limiter precedes the lookup', async () => {
    const limiter = countingLimiter(1)
    const go = () => t.post(UNKNOWN, { ports: { limiter } })
    expect(await code(await go())).toEqual([404, 'not_found'])
    expect(await code(await go())).toEqual([429, 'rate_limited'])
  })

  it('no binding: no limit; a limiter that throws is logged and the request proceeds', async () => {
    const ep = await open()
    for (let i = 0; i < 5; i++) expect((await t.post(ep.public_id)).status).toBe(202)
    const throwing = { limit: () => Promise.reject(new Error('limiter outage')) }
    expect((await t.post(ep.public_id, { ports: { limiter: throwing } })).status).toBe(202)
    expect(t.lines.some((l) => /rate_limiter_failed/.test(l))).toBe(true)
  })
})

describe('8. every outcome logs one tagged line, never a body, a signature value or a secret', () => {
  const outcomes = (from: number) => t.lines.slice(from).filter((l) => !/event_id_missing|rate_limiter_failed/.test(l))

  it('202, duplicate 200, 404, 405, 413, 415, 400, 401, 429, 500 and 503 each log one line naming the outcome code', async () => {
    const { ep: gh, secret } = await t.endpoint(GH)
    const free = await open('free')
    const dup = await t.endpoint({ name: 'dup', scheme: 'none', event_id_header: 'X-Event' })
    const conn = await open('conn')
    await t.k.e.d1!.prepare("update inbound_endpoints set scheme = 'integration' where id = ?").bind(conn.id).run()
    const sig = (b: string) => ({ 'X-Hub-Signature-256': `sha256=${hmacHex(secret!, b)}`, 'x-github-delivery': 'g1' })
    const limiter = countingLimiter(0)
    const cases: Array<[string, string, () => Promise<Response>]> = [
      ['202', 'received', () => t.post(gh.public_id, { body: '{"s":"BODYTEXT"}', headers: sig('{"s":"BODYTEXT"}') })],
      [
        '200',
        'duplicate',
        async () => (
          await t.post(dup.ep.public_id, { headers: { 'x-event': 'e' } }),
          t.post(dup.ep.public_id, { headers: { 'x-event': 'e' } })
        ),
      ],
      ['404', 'not_found', () => t.post(UNKNOWN)],
      ['405', 'method_not_allowed', () => t.post(free.public_id, { method: 'GET', body: null })],
      [
        '413',
        'payload_too_large',
        () => t.post(free.public_id, { headers: { 'content-length': String(2 * 1024 * 1024) } }),
      ],
      ['415', 'unsupported_media_type', () => t.post(free.public_id, { contentType: 'text/html' })],
      ['400', 'invalid_body', () => t.post(free.public_id, { body: '{' })],
      [
        '401',
        'invalid_signature',
        () => t.post(gh.public_id, { headers: { 'X-Hub-Signature-256': 'sha256=' + 'f'.repeat(64) } }),
      ],
      ['429', 'rate_limited', () => t.post(free.public_id, { ports: { limiter } })],
      ['500', 'internal_error', () => t.post(free.public_id, { ports: { binding: failingWrites() } })],
      ['503', 'integration_unavailable', () => t.post(conn.public_id)],
    ]
    for (const [status, name, run] of cases) {
      const from = t.lines.length
      const res = await run()
      expect(String(res.status), name).toBe(status)
      const lines = outcomes(from)
      const taken = name === 'duplicate' ? lines.slice(-1) : lines
      expect(taken, name).toHaveLength(1)
      expect(taken[0], name).toContain(name)
      expect(taken[0], name).toMatch(/^\[inbound(:[a-z0-9-]+)?\] /)
    }
    // the endpoint is named once it is known, and not before
    expect(outcomes(0).find((l) => l.includes('not_found'))).toMatch(/^\[inbound\] /)
    expect(outcomes(0).find((l) => l.includes('invalid_signature'))).toMatch(/^\[inbound:gh\] /)
  })

  it('no line carries the body, a header value, a signature or a secret', async () => {
    const { ep, secret } = await t.endpoint(GH)
    const b = '{"private":"BODY-MARKER-42"}'
    const signature = `sha256=${hmacHex(secret!, b)}`
    await t.post(ep.public_id, {
      body: b,
      headers: {
        'X-Hub-Signature-256': signature,
        'x-github-delivery': 'DELIVERY-MARKER-9',
        'x-extra': 'EXTRA-MARKER',
      },
    })
    await t.post(ep.public_id, { body: b, headers: { 'X-Hub-Signature-256': 'sha256=' + 'e'.repeat(64) } })
    await t.post(ep.public_id, { body: '{', headers: { 'X-Hub-Signature-256': signature } })
    await t.post(ep.public_id, { body: b, headers: { 'X-Hub-Signature-256': signature }, ports: { key: null } })
    const all = t.lines.join('\n')
    expect(t.lines.length).toBeGreaterThan(3)
    for (const secretText of [
      'BODY-MARKER-42',
      signature,
      hmacHex(secret!, b),
      secret!,
      'EXTRA-MARKER',
      'e'.repeat(64),
    ]) {
      expect(all).not.toContain(secretText)
    }
  })
})
