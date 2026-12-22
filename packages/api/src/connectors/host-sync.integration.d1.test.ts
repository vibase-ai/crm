import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7, type D1Binding } from '@vibase/storage'
import { createApp } from '../rest/app.js'
import { memoryObjectStore, type ObjectStore } from '../objects/store.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { jobDriver } from '../test/job-workflow-kit.js'
import { nodeStreams } from '../test/streams.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { ConnectorHostError, createConnectorHost, type ConnectorHostPorts } from './host.js'

// [[CHN1131]] groups 2 and 3 ([[CHN211]] D10, D11): `host.known`, `host.cursor` and `host.setCursor` on core's host, on a local D1 binding with the real pipeline. The case tables are the ones the kit's fake host runs
// (`packages/connector/src/fake-host.test.ts`): the same refusals with the same codes.
let e: Engine
let objects: ObjectStore & { list(prefix: string): Promise<string[]> }
let ports: ConnectorHostPorts
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('sandbox'), ('other')").run()
  objects = memoryObjectStore() as typeof objects
  ports = { settings: async () => ({}), credential: async () => null, storeCredential: async () => undefined }
})
afterEach(async () => {
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

const NOW = new Date('2026-12-01T10:00:00.000Z')
const sandbox = { id: 'sandbox', provider: { id: 'sandbox' } }
const other = { id: 'other', provider: { id: 'other' } }
const deps = () => ({
  binding: e.binding,
  organizationId: e.organizationId,
  objects,
  streams: nodeStreams(),
  clock: () => NOW,
  newId: () => uuidv7(NOW),
  randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  ports,
})
const hostFor = (c = sandbox) => createConnectorHost(deps(), c)

let seq = 0
async function seed(over: Record<string, unknown> = {}): Promise<string> {
  const connector = 'connector' in over ? over.connector : 'sandbox'
  const identity = await e.insert('identities', {
    kind: 'email',
    value: `own${seq++}@sandbox.test`,
    contact_id: null,
    own: true,
  })
  const row = await e.insert('connections', {
    provider: connector === null ? 'google' : connector === 'other' ? 'other' : 'sandbox',
    connector,
    capabilities: connector === null ? null : ['capture', 'send'],
    account_id: `acct-${seq++}`,
    identity_id: identity.id,
    owner_id: e.userId,
    status: 'active',
    granted_scopes: [],
    connected_at: '2026-10-22T08:00:00.000Z',
    ...over,
  })
  return row.id as string
}
const bytes = (text: string) => new TextEncoder().encode(text)
const msg = (id: string) => ({
  provider_message_id: id,
  provider_thread_id: `thread-${id}`,
  external_id: `<${id}@sandbox.test>`,
  in_reply_to: null,
  thread_hints: [],
  occurred_at: '2026-12-01T09:00:00.000Z',
  subject: `Subject ${id}`,
  participants: [
    { kind: 'email', value: 'ann@example.test', role: 'from' },
    { kind: 'email', value: 'own@sandbox.test', role: 'to' },
  ],
  sent_by_connection: false,
  text: `Body of ${id}`,
  attachments: [],
  original: { bytes: bytes(`raw ${id}`), ext: 'eml', content_type: 'message/rfc822' },
})
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (err) {
    if (err instanceof ConnectorHostError) return err.code
    throw err
  }
  return 'no refusal'
}
const streams = async () =>
  (await e.d1!.prepare('select connection_id, stream, cursor, lease_until, run_id from connection_sync_streams').all())
    .results as Array<Record<string, unknown>>

describe('CHN1131 group 2: host.known (D10)', () => {
  it('answers only the ids captured on that connection: another connection of the same connector, and another connector’s, are not in the answer', async () => {
    const a = await seed()
    const b = await seed()
    const o = await seed({ connector: 'other' })
    await hostFor().capture(a, [msg('m1'), msg('m2')])
    await hostFor().capture(b, [msg('m3'), msg('m1')])
    await hostFor(other).capture(o, [msg('m4')])
    expect(await hostFor().known(a, ['m1', 'm2', 'm3', 'm4', 'zz'])).toEqual(['m1', 'm2'])
    expect(await hostFor().known(b, ['m4', 'm3', 'm2'])).toEqual(['m3'])
    expect(await hostFor(other).known(o, ['m1', 'm4'])).toEqual(['m4'])
  })
  it('answers in the order asked, each id once', async () => {
    const a = await seed()
    await hostFor().capture(a, [msg('m1'), msg('m2')])
    expect(await hostFor().known(a, ['m2', 'm9', 'm1', 'm2'])).toEqual(['m2', 'm1'])
  })
  it('empty input and a connection with nothing captured answer [], with no write', async () => {
    const a = await seed()
    const before = (await e.events()).length
    expect(await hostFor().known(a, [])).toEqual([])
    expect(await hostFor().known(a, ['m1'])).toEqual([])
    expect((await e.events()).length).toBe(before)
    expect(await streams()).toEqual([])
  })
  it('100 ids are fine, 101 are too_many_ids; a value that is not a list is invalid_message', async () => {
    const a = await seed()
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`)
    expect(await hostFor().known(a, ids(100))).toEqual([])
    expect(await code(hostFor().known(a, ids(101)))).toBe('too_many_ids')
    expect(await code(hostFor().known(a, 'm1' as never))).toBe('invalid_message')
  })
  const kinds: Array<[string, () => Promise<string>]> = [
    ['another connector’s connection', () => seed({ connector: 'other' })],
    ['a built-in google connection', () => seed({ connector: null })],
    ['a deleted connection', () => seed({ deleted_at: '2026-11-01T00:00:00.000Z' })],
    ['an unknown id', async () => uuidv7(NOW)],
  ]
  it.each(kinds)('%s is refused by name', async (_label, make) => {
    expect(await code(hostFor().known(await make(), ['m1']))).toMatch(/^connection_/)
  })
  it('a connection that is not active is still readable', async () => {
    const a = await seed()
    await hostFor().capture(a, [msg('m1')])
    await e.d1!.prepare("update connections set status = 'reauth_required' where id = ?").bind(a).run()
    expect(await hostFor().known(a, ['m1'])).toEqual(['m1'])
  })
})

describe('CHN1131 group 3: host.cursor and host.setCursor (D11)', () => {
  it('round-trips, null clears, an unknown name reads null', async () => {
    const a = await seed()
    expect(await hostFor().cursor(a, 'inbox')).toBeNull()
    await hostFor().setCursor(a, 'inbox', 'https://graph.test/delta?token=1')
    expect(await hostFor().cursor(a, 'inbox')).toBe('https://graph.test/delta?token=1')
    await hostFor().setCursor(a, 'inbox', 'next')
    expect(await hostFor().cursor(a, 'inbox')).toBe('next')
    await hostFor().setCursor(a, 'inbox', null)
    expect(await hostFor().cursor(a, 'inbox')).toBeNull()
    expect(await hostFor().cursor(a, 'sent')).toBeNull()
  })
  it('stores the stream connector:<connector id>:<name>, no lease, no event, attributed to the owner', async () => {
    const a = await seed()
    const before = (await e.events()).length
    await hostFor().setCursor(a, 'inbox', 'one')
    expect(await streams()).toEqual([
      { connection_id: a, stream: 'connector:sandbox:inbox', cursor: 'one', lease_until: null, run_id: null },
    ])
    expect((await e.rows('connection_sync_streams'))[0]).toMatchObject({ created_by: e.userId })
    expect((await e.events()).length).toBe(before)
  })
  it('clearing a cursor that was never set writes no row', async () => {
    const a = await seed()
    await hostFor().setCursor(a, 'inbox', null)
    expect(await streams()).toEqual([])
  })
  it('two connectors with the same name on their own connections, and two connections of one connector, never see each other', async () => {
    const a = await seed()
    const b = await seed()
    const o = await seed({ connector: 'other' })
    await hostFor().setCursor(a, 'inbox', 'a-inbox')
    await hostFor().setCursor(b, 'inbox', 'b-inbox')
    await hostFor(other).setCursor(o, 'inbox', 'o-inbox')
    await hostFor().setCursor(a, 'sent', 'a-sent')
    expect(await hostFor().cursor(a, 'inbox')).toBe('a-inbox')
    expect(await hostFor().cursor(b, 'inbox')).toBe('b-inbox')
    expect(await hostFor(other).cursor(o, 'inbox')).toBe('o-inbox')
    expect(await hostFor().cursor(b, 'sent')).toBeNull()
    // The stream names carry the connector id: the same name of two connectors is two rows, not one.
    expect((await streams()).map((s) => s.stream).sort()).toEqual([
      'connector:other:inbox',
      'connector:sandbox:inbox',
      'connector:sandbox:inbox',
      'connector:sandbox:sent',
    ])
  })
  it('does not disturb the mail stream’s own row (a cursor under the stream "mail" is a different stream)', async () => {
    const a = await seed()
    await e.insert('connection_sync_streams', {
      connection_id: a,
      stream: 'mail',
      cursor: 'history-9',
      created_by: e.userId,
    })
    await hostFor().setCursor(a, 'mail', 'mine')
    const rows = await streams()
    expect(rows.find((r) => r.stream === 'mail')!.cursor).toBe('history-9')
    expect(await hostFor().cursor(a, 'mail')).toBe('mine')
  })
  const refusals: Array<[string, (a: string) => Promise<unknown>, string]> = [
    ['a name with a capital', (a) => hostFor().cursor(a, 'Inbox'), 'invalid_cursor'],
    ['a name with a colon', (a) => hostFor().setCursor(a, 'in:box', 'x'), 'invalid_cursor'],
    ['an empty name', (a) => hostFor().cursor(a, ''), 'invalid_cursor'],
    ['a name of 41 characters', (a) => hostFor().cursor(a, `a${'b'.repeat(40)}`), 'invalid_cursor'],
    ['an empty value', (a) => hostFor().setCursor(a, 'inbox', ''), 'invalid_cursor'],
    ['a value over 8,192 characters', (a) => hostFor().setCursor(a, 'inbox', 'x'.repeat(8193)), 'invalid_cursor'],
    ['a value that is not a string', (a) => hostFor().setCursor(a, 'inbox', 5 as never), 'invalid_cursor'],
  ]
  it.each(refusals)('refuses %s by name, with no write', async (_label, call, expected) => {
    const a = await seed()
    expect(await code(call(a))).toBe(expected)
    expect(await streams()).toEqual([])
  })
  it('a value of 8,192 characters and a name of 40 are accepted', async () => {
    const a = await seed()
    await hostFor().setCursor(a, `a${'b'.repeat(39)}`, 'x'.repeat(8192))
    expect((await hostFor().cursor(a, `a${'b'.repeat(39)}`))?.length).toBe(8192)
  })
  const kinds: Array<[string, () => Promise<string>]> = [
    ['another connector’s connection', () => seed({ connector: 'other' })],
    ['a built-in google connection', () => seed({ connector: null })],
    ['a deleted connection', () => seed({ deleted_at: '2026-11-01T00:00:00.000Z' })],
    ['an unknown id', async () => uuidv7(NOW)],
  ]
  it.each(kinds)('%s is refused by name, read and write, with no write', async (_label, make) => {
    const id = await make()
    expect(await code(hostFor().cursor(id, 'inbox'))).toMatch(/^connection_/)
    expect(await code(hostFor().setCursor(id, 'inbox', 'x'))).toMatch(/^connection_/)
    expect(await streams()).toEqual([])
  })
  it('the connection’s purge removes the rows', async () => {
    const SCOPES = ['connections:read', 'connections:write']
    const app = createApp({
      storage: () => e.binding as D1Binding,
      credentials: e.credentials,
      userAuthenticator: fakeUserAuthenticator(),
      clock: () => NOW,
      newId: () => uuidv7(NOW),
      objects,
      connectors: [sandbox as never],
      connectorHost: (c) => createConnectorHost(deps(), c),
    })
    const mine = await seed()
    const kept = await seed()
    await hostFor().setCursor(mine, 'inbox', 'one')
    await hostFor().setCursor(mine, 'sent', 'two')
    await hostFor().setCursor(kept, 'inbox', 'three')
    const identityId = (await e.rows('connections')).find((c) => c.id === mine)!.identity_id
    const address = String((await e.rows('identities')).find((r) => r.id === identityId)!.value)
    const res = await app.request(`https://vibase.test/meta/v1/connections/${mine}/purge`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes: SCOPES })}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ confirm: address }),
    })
    expect(res.status, await res.clone().text()).toBe(202)
    await jobDriver(e, objects, { now: Date.now() }).run()
    expect((await streams()).map((s) => [s.connection_id, s.stream])).toEqual([[kept, 'connector:sandbox:inbox']])
  })
})
