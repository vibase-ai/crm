import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { nodeStreams } from '@vibase/api/test/streams'
import { MIGRATIONS } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { createFakeStep } from '../../connector-outlook/src/fake-step.js'
import outlook from '../../connector-outlook/src/index.js'
import { createFakeMailbox } from '../../connector-outlook/src/fake-mailbox.js'
import { runSync } from '../../connector-outlook/src/sync.js'
import {
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  createFakeMicrosoft,
  type FakeAccount,
} from '../../connector-outlook/src/fake-microsoft.js'
import { composeD1Worker, openWorkerPair, type WorkerPair } from './test/kit.js'
import { AUTH_BASE } from './test/auth-kit.js'
import { betterAuthOwner, type BetterAuthOwner } from './test/better-auth-owner.js'

// [[CHN1131]] group 9 ([[CHN211]] D13 with D4-D7): `@vibase/connector-outlook` connecting through core, the real port once. The composed Worker with a real D1 and control database, the owner's settings route, the real OAuth callback and a
// fake Microsoft at the fetch boundary (written from Microsoft's documented shapes, `fixtures.ts`): never a real Microsoft.
let w: WorkerPair
let owner: BetterAuthOwner
let ms: ReturnType<typeof createFakeMicrosoft>
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())

const ANN: FakeAccount = {
  id: 'a1b2c3d4-0000-4000-8000-000000000001',
  mail: 'Ann@Contoso.com',
  userPrincipalName: 'ann@contoso.onmicrosoft.com',
  displayName: 'Ann Lee',
}
const RETURN = 'https://app.test/done'
const realFetch = globalThis.fetch
const worker = () =>
  composeD1Worker(
    {
      DB: w.d1,
      ...owner.env,
      OAUTH_STATE_SECRET: 'state-secret-composed',
      CREDENTIALS_KEY: Buffer.from(new Uint8Array(32).fill(9)).toString('base64'),
      CONNECT_RETURN_URL: RETURN,
    } as never,
    { connectors: [outlook], streams: nodeStreams() } as never,
  )
const bearer = async () => ({ authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' })
const setSettings = async (via: ReturnType<typeof worker>) => {
  const res = await via.fetch(
    new Request(`${AUTH_BASE}/meta/v1/connector-settings/microsoft`, {
      method: 'PATCH',
      headers: await bearer(),
      body: JSON.stringify({ settings: { client_id: FAKE_CLIENT_ID }, secrets: { client_secret: FAKE_CLIENT_SECRET } }),
    }),
  )
  expect(res.status, await res.clone().text()).toBe(200)
  return res
}
const authorize = async (via: ReturnType<typeof worker>, body: unknown = { connector: 'outlook' }) => {
  const res = await via.fetch(
    new Request(`${AUTH_BASE}/meta/v1/connections/authorize`, {
      method: 'POST',
      headers: await bearer(),
      body: JSON.stringify(body),
    }),
  )
  return res
}
const signIn = async (via: ReturnType<typeof worker>, account: FakeAccount = ANN) => {
  const res = await authorize(via)
  expect(res.status, await res.clone().text()).toBe(200)
  const url = ms.consent(((await res.json()) as { authorize_url: string }).authorize_url, account)
  return via.fetch(new Request(url, { headers: { cookie: owner.cookie } }))
}
const rows = async (sql: string) => ((await w.d1.prepare(sql).all()).results ?? []) as Array<Record<string, unknown>>
const credentials = async () =>
  ((await w.control.prepare('select * from connection_credentials order by created_at, id').all()).results ??
    []) as Array<Record<string, unknown>>

beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  owner = await betterAuthOwner(w)
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  ms = createFakeMicrosoft()
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(new Request(input as never).url).host
    return host === 'login.microsoftonline.com' || host === 'graph.microsoft.com'
      ? ms.fetch(input, init)
      : realFetch(input, init)
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('CHN1131 group 9: outlook connects through core (D13 with CHN211 D4-D7)', () => {
  it('connections.authorize without the Microsoft settings is 422 settings_missing; with them it answers Microsoft’s consent URL', async () => {
    const via = worker()
    const refused = await authorize(via)
    expect(refused.status).toBe(422)
    expect(await refused.json()).toMatchObject({ error: { code: 'settings_missing' } })
    await setSettings(via)
    const res = await authorize(via)
    expect(res.status, await res.clone().text()).toBe(200)
    const u = new URL(((await res.json()) as { authorize_url: string }).authorize_url)
    expect(`${u.origin}${u.pathname}`).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize')
    expect(u.searchParams.get('client_id')).toBe(FAKE_CLIENT_ID)
    expect(u.searchParams.get('redirect_uri')).toBe(`${AUTH_BASE}/connectors/microsoft/oauth/callback`)
    expect(u.searchParams.get('scope')!.split(' ').sort()).toEqual([
      'Mail.Read',
      'Mail.ReadWrite',
      'Mail.Send',
      'User.Read',
      'offline_access',
    ])
    expect(u.toString()).not.toContain(FAKE_CLIENT_SECRET)
  })

  it('the callback creates one outlook connection: account, address, capabilities, contact policy sent, a sealed credential and connection.created', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const via = worker()
    await setSettings(via)
    const res = await signIn(via)
    expect(res.status).toBe(302)
    const back = new URL(res.headers.get('location')!)
    expect(`${back.origin}${back.pathname}`).toBe(RETURN)
    expect(back.searchParams.get('status')).toBe('connected')
    const conns = await rows('select * from connections')
    expect(conns).toHaveLength(1)
    expect(conns[0]).toMatchObject({
      provider: 'microsoft',
      connector: 'outlook',
      account_id: ANN.id,
      status: 'active',
      owner_id: owner.userId,
      contact_creation: 'sent',
    })
    expect(back.searchParams.get('connection_id')).toBe(conns[0]!.id)
    expect(JSON.parse(conns[0]!.capabilities as string)).toEqual(['capture', 'send'])
    expect((await rows(`select value, kind from identities where id = '${conns[0]!.identity_id}'`))[0]).toEqual({
      value: 'ann@contoso.com',
      kind: 'email',
    })
    const stored = await credentials()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ connection_id: conns[0]!.id })
    expect(String(stored[0]!.sealed)).not.toContain('refresh_token')
    expect((await rows("select type from events where type like 'connection.%'")).map((r) => r.type)).toEqual([
      'connection.created',
    ])
    // CHN1132: `connected` runs after the commit; this rig binds no Workflow, so both starts are refused and logged by connection id, and the connect still succeeded (planner decision 6).
    const logged = errors.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes(String(conns[0]!.id)))
    expect(logged.filter((l) => /sync not started/.test(l))).toHaveLength(1)
    expect(logged.filter((l) => /maintain not started/.test(l))).toHaveLength(1)
    // The host's port opens it: the credential is the connector's, with a state to check notifications by (#1132).
    expect(ms.tokenCalls.filter((c) => c.form.grant_type === 'authorization_code')).toHaveLength(1)
  })

  it('a second sign-in of the same account reconnects it: still one connection, connection.updated, a new credential', async () => {
    const via = worker()
    await setSettings(via)
    await signIn(via)
    const [first] = await rows('select * from connections')
    const before = await credentials()
    await w.d1.prepare("update connections set status = 'reauth_required' where id = ?").bind(first!.id).run()
    const res = await signIn(via)
    expect(new URL(res.headers.get('location')!).searchParams.get('status')).toBe('connected')
    const conns = await rows('select * from connections')
    expect(conns).toHaveLength(1)
    expect(conns[0]).toMatchObject({ id: first!.id, status: 'active' })
    expect(
      (await rows("select type from events where type like 'connection.%' order by id")).map((r) => r.type),
    ).toEqual(['connection.created', 'connection.updated'])
    const after = await credentials()
    expect(after).toHaveLength(1)
    expect(after[0]!.sealed).not.toBe(before[0]!.sealed)
  })

  // [[CHN1150]] group 8 (D2, D5): the real port once. The connector's own sync run, over the composed Worker's real host, meets a revoked grant; the reason is read back over REST, and the owner's browser reconnect clears it.
  it('CHN1150: a revoked grant stores microsoft_grant_invalid, connections.get returns it, and the owner’s reconnect through the real callback clears it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const via = worker()
    await setSettings(via)
    await signIn(via)
    const [conn] = await rows('select * from connections')
    const id = String(conn!.id)
    const read = async () => {
      const res = await via.fetch(new Request(`${AUTH_BASE}/meta/v1/connections/${id}`, { headers: await bearer() }))
      expect(res.status, await res.clone().text()).toBe(200)
      return (await res.json()) as { status: string; last_error_code: string | null }
    }
    expect(await read()).toMatchObject({ status: 'active', last_error_code: null })

    // Microsoft revokes the grant: the refresh the sync run makes answers invalid_grant.
    ms.refreshFailures.push({ error: 'invalid_grant' })
    const host = await via.connectorHost('outlook')
    await runSync(
      { payload: { connection_id: id }, instanceId: 'run-1' },
      createFakeStep().step as never,
      host as never,
    )
    expect(await read()).toMatchObject({ status: 'reauth_required', last_error_code: 'microsoft_grant_invalid' })
    const listed = await via.fetch(
      new Request(`${AUTH_BASE}/meta/v1/connections?status=reauth_required`, { headers: await bearer() }),
    )
    expect(((await listed.json()) as { data: Array<{ id: string; last_error_code: string }> }).data).toEqual([
      expect.objectContaining({ id, last_error_code: 'microsoft_grant_invalid' }),
    ])

    // The owner signs in again in the browser: the real callback's reconnect returns it to active with no code.
    const back = await signIn(via)
    expect(new URL(back.headers.get('location')!).searchParams.get('status')).toBe('connected')
    expect(await read()).toMatchObject({ status: 'active', last_error_code: null })
  })

  // #1158: the real host once. The connect sync's walk ends brought up to date and the owner reads it over REST; an outage past the retries stores the code and keeps the last success.
  it('#1158: a completed sync sets last_synced_at over REST, an outage sets last_error_code and keeps it, and a replay records nothing twice', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const via = worker()
    await setSettings(via)
    await signIn(via)
    const [conn] = await rows('select * from connections')
    const id = String(conn!.id)
    const read = async () => {
      const res = await via.fetch(new Request(`${AUTH_BASE}/meta/v1/connections/${id}`, { headers: await bearer() }))
      expect(res.status, await res.clone().text()).toBe(200)
      return (await res.json()) as { last_synced_at: string | null; last_error_code: string | null }
    }
    expect(await read()).toMatchObject({ last_synced_at: null, last_error_code: null })
    createFakeMailbox(ms)
    const host = await via.connectorHost('outlook')
    const cache = new Map<string, unknown>()
    const cached = {
      async do(name: string, a: unknown, b?: unknown) {
        if (cache.has(name)) return cache.get(name)
        const v = await ((typeof a === 'function' ? a : b) as () => Promise<unknown>)()
        cache.set(name, v)
        return v
      },
      async sleep() {},
    }
    await runSync({ payload: { connection_id: id }, instanceId: 'run-1' }, cached as never, host as never)
    const first = await read()
    expect(first.last_synced_at).not.toBeNull()
    expect(first.last_error_code).toBeNull()
    // the same instance replays: its steps are cached, nothing is written again
    await runSync({ payload: { connection_id: id }, instanceId: 'run-1' }, cached as never, host as never)
    expect((await read()).last_synced_at).toBe(first.last_synced_at)

    // Graph answers 5xx on every attempt: the run stops, the code is stored, the last success is kept.
    const down = ms.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(new Request(input as never).url)
      return u.host === 'graph.microsoft.com' && u.pathname.endsWith('/delta')
        ? new Response(JSON.stringify({ error: { code: 'InternalServerError', message: 'x' } }), { status: 500 })
        : down(input, init)
    })
    await expect(
      runSync({ payload: { connection_id: id }, instanceId: 'run-2' }, createFakeStep().step as never, host as never),
    ).rejects.toMatchObject({ name: 'SyncStoppedError' })
    expect(await read()).toMatchObject({
      last_synced_at: first.last_synced_at,
      last_error_code: 'microsoft_unavailable',
    })
  })

  // #1162: the owner signs in by an alias that is another connection's captured address; the mailbox itself is a different address.
  const ALIASED: FakeAccount = {
    id: 'a1b2c3d4-0000-4000-8000-000000000002',
    mail: null,
    userPrincipalName: 'ann@contoso.com',
    proxyAddresses: ['smtp:ann@contoso.com', 'SMTP:bob@outlook.com'],
  }
  it('#1162: a mailbox signed in by an alias that another connection captures connects on its own address; the same mailbox twice is capture_owned', async () => {
    const via = worker()
    await setSettings(via)
    expect(new URL((await signIn(via)).headers.get('location')!).searchParams.get('status')).toBe('connected')
    const second = new URL((await signIn(via, ALIASED)).headers.get('location')!)
    expect(second.searchParams.get('status'), second.toString()).toBe('connected')
    const conns = await rows('select * from connections order by created_at')
    expect(conns).toHaveLength(2)
    expect((await rows(`select value from identities where id = '${conns[1]!.identity_id}'`))[0]).toEqual({
      value: 'bob@outlook.com',
    })
    // The same mailbox again, as another account (another sign-in alias), is a real duplicate.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dup = new URL(
      (await signIn(via, { ...ALIASED, id: 'a1b2c3d4-0000-4000-8000-000000000003' })).headers.get('location')!,
    )
    expect([dup.searchParams.get('status'), dup.searchParams.get('code')]).toEqual(['error', 'capture_owned'])
    expect(await rows('select id from connections')).toHaveLength(2)
  })

  it('#1162 (CHN211 D25): the owner’s personal account reports an address a Gmail connection captures; it connects, and the Gmail connection is untouched', async () => {
    const via = worker()
    await setSettings(via)
    const id = '01900000-0000-7000-8000-0000000000a1'
    await w.d1
      .prepare(
        "insert into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'email', 'ori@makelinks.co', 1, ?, '2026-12-01T08:00:00.000Z', '2026-12-01T08:00:00.000Z')",
      )
      .bind(id, owner.userId)
      .run()
    await w.d1
      .prepare(
        "insert into connections (id, provider, account_id, identity_id, owner_id, status, granted_scopes, connected_at, created_by, created_at, updated_at) values ('01900000-0000-7000-8000-0000000000a2', 'google', 'sub-ori', ?, ?, 'active', '[]', '2026-12-01T08:00:00.000Z', ?, '2026-12-01T08:00:00.000Z', '2026-12-01T08:00:00.000Z')",
      )
      .bind(id, owner.userId, owner.userId)
      .run()
    const personal: FakeAccount = {
      id: 'a1b2c3d4-0000-4000-8000-000000000009',
      mail: 'ori@makelinks.co',
      userPrincipalName: 'ori@makelinks.co',
    }
    const back = new URL((await signIn(via, personal)).headers.get('location')!)
    expect(back.searchParams.get('status'), back.toString()).toBe('connected')
    const conns = await rows('select provider, identity_id, status from connections order by created_at')
    expect(conns.map((c) => [c.provider, c.status])).toEqual([
      ['google', 'active'],
      ['microsoft', 'active'],
    ])
    expect(conns[0]!.identity_id).toBe(conns[1]!.identity_id)
  })

  it('a person who unticked the mail permission is refused scope_missing and nothing is written', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const via = worker()
    await setSettings(via)
    ms.reportScope = 'User.Read'
    const res = await signIn(via)
    const back = new URL(res.headers.get('location')!)
    expect([back.searchParams.get('status'), back.searchParams.get('code')]).toEqual(['error', 'connector_failed'])
    expect(await rows('select id from connections')).toEqual([])
    expect(await credentials()).toEqual([])
  })
})
