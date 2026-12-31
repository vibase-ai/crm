import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { dueConnections } from '../sync/request.js'
import { seedGmailConnection } from '../test/gmail-sync.js'
import { memoryObjectStore } from '../objects/store.js'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { nodeStreams } from '../test/streams.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { ConnectorHostError, createConnectorHost, type ConnectorHostPorts } from './host.js'

// [[CHN1152]] groups 1 to 3 (D3, D4, D5): `host.recordSync` writes a connector connection's sync outcome to its `mail` stream row, and `connections.get` and `connections.list` read it back as `last_synced_at` and `last_error_code`.
const registry = createVibaseRegistry()
let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('sandbox')").run()
  app = createApp({ storage: () => e.binding, registry, userAuthenticator: fakeUserAuthenticator() })
})
afterEach(async () => {
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

const NOW = new Date('2026-12-30T10:00:00.000Z')
// The host's clock; a test that needs distinct instants moves it (CHN1152 review round 1).
let clockNow = NOW
beforeEach(() => {
  clockNow = NOW
})
const ports: ConnectorHostPorts = {
  settings: async () => ({}),
  credential: async () => null,
  storeCredential: async () => {},
}
const host = () =>
  createConnectorHost(
    {
      binding: e.binding,
      organizationId: e.organizationId,
      objects: memoryObjectStore(),
      streams: nodeStreams(),
      clock: () => clockNow,
      newId: () => uuidv7(NOW),
      randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
      ports,
    },
    { id: 'sandbox', provider: { id: 'sandbox' } },
  )

let seq = 0
async function seed(status = 'active', over: Record<string, unknown> = {}) {
  const identity = await e.insert('identities', {
    kind: 'email',
    value: `own${seq++}@sandbox.test`,
    contact_id: null,
    own: true,
  })
  const c = await e.insert('connections', {
    provider: 'sandbox',
    connector: 'sandbox',
    capabilities: ['capture', 'send'],
    account_id: `acct-${seq++}`,
    identity_id: identity.id,
    owner_id: e.userId,
    status,
    granted_scopes: [],
    connected_at: '2026-10-22T08:00:00.000Z',
    ...over,
  })
  return String(c.id)
}
const token = () =>
  mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: registry.declaredScopes(),
    kind: 'user',
  })
const get = async (path: string) => {
  const res = await app.request(`https://vibase.test${path}`, { headers: { authorization: `Bearer ${token()}` } })
  return { status: res.status, body: (await res.json()) as any }
}
const streams = async (id: string) => (await e.rows('connection_sync_streams')).filter((r) => r.connection_id === id)
const read = async (id: string) => {
  const one = await get(`/meta/v1/connections/${id}`)
  expect(one.status, JSON.stringify(one.body)).toBe(200)
  return one.body
}
const caught = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (x) => x,
  )
const T0 = NOW.toISOString()
const T1 = new Date(NOW.getTime() + 60_000).toISOString()
const T2 = new Date(NOW.getTime() + 120_000).toISOString()

describe('CHN1152 group 1: recordSync on the real host (D3, D4)', () => {
  it('ok on a connection with no mail row creates it; an error keeps the success; ok clears the error', async () => {
    const id = await seed()
    expect(await streams(id)).toEqual([])
    const eventsBefore = (await e.events()).length
    await host().recordSync(id, { ok: true })
    let rows = await streams(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      stream: 'mail',
      last_synced_at: T0,
      // [[CHN1178]] D6: a recorded success also ends a waiting request (`syncing` compares with `last_success_at`).
      last_success_at: T0,
      last_error_code: null,
      last_error_at: null,
      created_by: e.userId,
    })
    clockNow = new Date(T1)
    await host().recordSync(id, { ok: false, code: 'zernio_unreachable' })
    rows = await streams(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      last_synced_at: T0,
      last_success_at: T0,
      last_error_code: 'zernio_unreachable',
      last_error_at: T1,
    })
    clockNow = new Date(T2)
    await host().recordSync(id, { ok: true })
    rows = await streams(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      last_synced_at: T2,
      last_success_at: T2,
      last_error_code: null,
      last_error_at: null,
    })
    expect((await e.events()).length).toBe(eventsBefore)
  })

  it('an error on a connection with no row creates it with no success time', async () => {
    const id = await seed()
    await host().recordSync(id, { ok: false, code: 'zernio_history_incomplete' })
    expect((await streams(id))[0]).toMatchObject({
      last_synced_at: null,
      last_error_code: 'zernio_history_incomplete',
      last_error_at: T0,
    })
  })

  it('ok clears a reason setStatus stored, and an error leaves the status alone', async () => {
    const id = await seed('active')
    await host().setStatus(id, 'reauth_required', 'zernio_key_rejected')
    expect((await read(id)).last_error_code).toBe('zernio_key_rejected')
    await host().recordSync(id, { ok: true })
    expect((await read(id)).last_error_code).toBeNull()
    await host().recordSync(id, { ok: false, code: 'zernio_unreachable' })
    expect((await e.rows('connections')).find((r) => r.id === id)!.status).toBe('reauth_required')
  })

  it('an outcome that is neither shape is refused invalid_reason and writes nothing', async () => {
    const id = await seed()
    for (const bad of [undefined, null, {}, { ok: 'yes' }, { ok: false }, 'ok'] as never[]) {
      const err = await caught(host().recordSync(id, bad))
      expect(err, JSON.stringify(bad)).toBeInstanceOf(ConnectorHostError)
      expect(err.code).toBe('invalid_reason')
    }
    expect(await streams(id)).toEqual([])
  })
})

describe('CHN1152 group 2: recordSync refusals (D3)', () => {
  const codes: Array<[string, string]> = [
    ['an empty string', ''],
    ['an uppercase code', 'Zernio_unreachable'],
    ['a message with spaces', 'could not reach zernio'],
    ['65 characters', `a${'b'.repeat(64)}`],
  ]
  it.each(codes)('%s is invalid_reason and writes no row', async (_n, code) => {
    const id = await seed()
    const err = await caught(host().recordSync(id, { ok: false, code }))
    expect(err).toBeInstanceOf(ConnectorHostError)
    expect(err.code).toBe('invalid_reason')
    expect(await streams(id)).toEqual([])
  })

  it('a code that is refused leaves an existing row unchanged', async () => {
    const id = await seed()
    await host().recordSync(id, { ok: true })
    const before = await streams(id)
    await expect(host().recordSync(id, { ok: false, code: 'Bad Code' })).rejects.toMatchObject({
      code: 'invalid_reason',
    })
    expect(await streams(id)).toEqual(before)
  })

  it('another connector’s connection is connection_not_owned and a deleted one connection_not_found; nothing is written', async () => {
    const other = await seed('active', { connector: 'other' })
    const gone = await seed('active', { deleted_at: '2026-12-01T00:00:00.000Z' })
    await expect(host().recordSync(other, { ok: true })).rejects.toMatchObject({ code: 'connection_not_owned' })
    await expect(host().recordSync(gone, { ok: true })).rejects.toMatchObject({ code: 'connection_not_found' })
    await expect(host().recordSync(uuidv7(NOW), { ok: true })).rejects.toMatchObject({ code: 'connection_not_found' })
    expect(await streams(other)).toEqual([])
    expect(await streams(gone)).toEqual([])
  })

  it('the order of refusals: invalid_reason before the connection is looked up', async () => {
    await expect(host().recordSync(uuidv7(NOW), { ok: false, code: 'Bad' })).rejects.toMatchObject({
      code: 'invalid_reason',
    })
  })
})

describe('CHN1152 group 3: the read-back and Gmail left alone (D1, D5)', () => {
  it('connections.get and connections.list return the recorded values and syncing false', async () => {
    const id = await seed()
    await host().recordSync(id, { ok: true })
    await host().recordSync(id, { ok: false, code: 'zernio_unreachable' })
    const one = await read(id)
    expect([one.last_synced_at, one.last_error_code, one.syncing]).toEqual([T0, 'zernio_unreachable', false])
    const list = await get('/meta/v1/connections')
    expect(list.status, JSON.stringify(list.body)).toBe(200)
    const row = list.body.data.find((c: any) => c.id === id)
    expect([row.last_synced_at, row.last_error_code, row.syncing]).toEqual([T0, 'zernio_unreachable', false])
  })

  it('a Gmail connection’s three values are unchanged beside it, and Gmail’s sync selection ignores the connector row', async () => {
    const googleId = await seedGmailConnection(e, {
      key: new Uint8Array(32).fill(3),
      refreshToken: 'rt',
      mailbox: 'g@vibase.test',
    })
    const id = await seed()
    const before = await read(googleId)
    const dueBefore = await dueConnections({ binding: e.binding, organizationId: e.organizationId }, NOW)
    await host().recordSync(id, { ok: true })
    await host().recordSync(id, { ok: false, code: 'zernio_unreachable' })
    const after = await read(googleId)
    expect([after.last_synced_at, after.last_error_code, after.syncing]).toEqual([
      before.last_synced_at,
      before.last_error_code,
      before.syncing,
    ])
    expect(await dueConnections({ binding: e.binding, organizationId: e.organizationId }, NOW)).toEqual(dueBefore)
    expect(dueBefore).toEqual([googleId])
  })
})
