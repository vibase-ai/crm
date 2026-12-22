import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineProvider } from '@vibase/connector'
import { nodeStreams } from '@vibase/api/test/streams'
import {
  OAUTH_ID,
  OAUTH_PROVIDER,
  consent,
  oauthCalls,
  oauthConnector,
  resetOAuth,
} from '@vibase/api/test/oauth-connector'
import { MIGRATIONS } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { composeD1Worker, openWorkerPair, type WorkerPair } from './test/kit.js'
import { AUTH_BASE } from './test/auth-kit.js'
import { betterAuthOwner, type BetterAuthOwner } from './test/better-auth-owner.js'

// [[CHN211]] group 5 (D6): the connector OAuth callback through the real Worker composition (the real ports, not a stubbed router). The exact path `/connectors/<provider>/oauth/callback` is core's, answered before the provider's
// ingress, which keeps every other path of the provider; the success writes the connection, the sealed credential and `connection.created`, runs `connected` once after the commit and returns to the configured page.
let w: WorkerPair
let owner: BetterAuthOwner
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())

const RETURN = 'https://app.test/done'
const ingressed: string[] = []
const provider = defineProvider({
  id: OAUTH_PROVIDER,
  ingress: async (req) => {
    ingressed.push(`${req.method} ${new URL(req.url).pathname}`)
    return { events: [] }
  },
})
const worker = () =>
  composeD1Worker(
    {
      DB: w.d1,
      ...owner.env,
      OAUTH_STATE_SECRET: 'state-secret-composed',
      CREDENTIALS_KEY: Buffer.from(new Uint8Array(32).fill(9)).toString('base64'),
      CONNECT_RETURN_URL: RETURN,
    } as never,
    { connectors: [oauthConnector({ provider })], streams: nodeStreams() } as never,
  )
const authorize = async (via: ReturnType<typeof worker>) => {
  const res = await via.fetch(
    new Request(`${AUTH_BASE}/meta/v1/connections/authorize`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ connector: OAUTH_ID }),
    }),
  )
  expect(res.status, await res.clone().text()).toBe(200)
  return ((await res.json()) as { authorize_url: string }).authorize_url
}
const callback = (via: ReturnType<typeof worker>, url: string, cookie: string | null = owner.cookie) =>
  via.fetch(new Request(url, cookie ? { headers: { cookie } } : {}))
const rows = async (sql: string) => ((await w.d1.prepare(sql).all()).results ?? []) as Array<Record<string, unknown>>
const credentials = async () =>
  ((await w.control.prepare('select * from connection_credentials').all()).results ?? []) as Array<
    Record<string, unknown>
  >

beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  owner = await betterAuthOwner(w)
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  resetOAuth()
  ingressed.length = 0
})

describe('CHN211 group 5: the callback through the composed Worker (D6)', () => {
  it('answers the exact callback path in core, and the provider’s ingress never sees it', async () => {
    const via = worker()
    const url = consent(await authorize(via), { account_id: 'acct-ann', address: 'ann@example.test' })
    expect(new URL(url).pathname).toBe(`/connectors/${OAUTH_PROVIDER}/oauth/callback`)
    const res = await callback(via, url)
    expect(res.status).toBe(302)
    expect(ingressed).toEqual([])
  })

  it('other /connectors/<provider>/* paths still reach the ingress', async () => {
    const via = worker()
    for (const path of [
      `/connectors/${OAUTH_PROVIDER}/hook`,
      `/connectors/${OAUTH_PROVIDER}/oauth`,
      `/connectors/${OAUTH_PROVIDER}/oauth/callback/extra`,
      `/connectors/${OAUTH_PROVIDER}/oauth/callbacks`,
    ]) {
      const res = await via.fetch(new Request(`${AUTH_BASE}${path}`, { method: 'POST', body: '{}' }))
      expect(res.status, path).toBe(200)
    }
    expect(ingressed).toHaveLength(4)
  })

  it('a success: complete got the code, the same redirect URI and the derived verifier; one connection with its sealed credential and event; connected once, after commit; redirect to the configured return', async () => {
    const via = worker()
    const authorizeUrl = await authorize(via)
    const url = consent(authorizeUrl, { account_id: 'acct-ann', address: 'Ann@Example.test' })
    const res = await callback(via, url)
    expect(res.status).toBe(302)
    const back = new URL(res.headers.get('location')!)
    expect(`${back.origin}${back.pathname}`).toBe(RETURN)
    expect(back.searchParams.get('status')).toBe('connected')
    const conns = await rows('select * from connections')
    expect(conns).toHaveLength(1)
    expect(conns[0]).toMatchObject({
      provider: OAUTH_PROVIDER,
      connector: OAUTH_ID,
      account_id: 'acct-ann',
      status: 'active',
      owner_id: owner.userId,
    })
    expect(back.searchParams.get('connection_id')).toBe(conns[0]!.id)
    expect(JSON.parse(conns[0]!.capabilities as string)).toEqual(['capture', 'send'])
    expect(oauthCalls.complete).toHaveLength(1)
    expect(oauthCalls.complete[0]).toMatchObject({
      code: new URL(url).searchParams.get('code'),
      redirect_uri: `${AUTH_BASE}/connectors/${OAUTH_PROVIDER}/oauth/callback`,
    })
    const stored = await credentials()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ connection_id: conns[0]!.id, created_by: owner.userId })
    expect(String(stored[0]!.sealed)).not.toContain('refresh_token')
    expect((await rows("select type from events where type like 'connection.%'")).map((r) => r.type)).toEqual([
      'connection.created',
    ])
    expect(oauthCalls.connected).toEqual([
      { id: conns[0]!.id, account_id: 'acct-ann', address: 'ann@example.test', capabilities: ['capture', 'send'] },
    ])
    expect(oauthCalls.connectedSaw[0]).toEqual([expect.objectContaining({ id: conns[0]!.id })])
  })

  it('a refusal travels to the configured return as status and code, and writes nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const via = worker()
    const url = consent(
      await authorize(via),
      { account_id: 'acct-ann', address: 'ann@example.test' },
      { error: 'access_denied' },
    )
    const res = await callback(via, url)
    expect(res.status).toBe(302)
    const back = new URL(res.headers.get('location')!)
    expect([back.searchParams.get('status'), back.searchParams.get('code')]).toEqual(['error', 'consent_denied'])
    expect(await rows('select id from connections')).toEqual([])
    expect(await credentials()).toEqual([])
  })

  it('refuses a browser without the starter’s session on the composed Worker (better-auth binds the person)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const via = worker()
    const url = consent(await authorize(via), { account_id: 'acct-ann', address: 'ann@example.test' })
    const res = await callback(via, url, null)
    const back = new URL(res.headers.get('location')!)
    expect(back.searchParams.get('code')).toBe('session_mismatch')
    expect(oauthCalls.complete).toEqual([])
  })

  it('an instance without OAUTH_STATE_SECRET answers the authorize 501 and the callback is no route that spends a code', async () => {
    const bare = composeD1Worker(
      { DB: w.d1, ...owner.env } as never,
      { connectors: [oauthConnector({ provider })], streams: nodeStreams() } as never,
    )
    const res = await bare.fetch(
      new Request(`${AUTH_BASE}/meta/v1/connections/authorize`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ connector: OAUTH_ID }),
      }),
    )
    expect(res.status).toBe(501)
    const cb = await bare.fetch(new Request(`${AUTH_BASE}/connectors/${OAUTH_PROVIDER}/oauth/callback?code=x&state=y`))
    expect(cb.status).toBe(404)
    expect(oauthCalls.complete).toEqual([])
  })
})
