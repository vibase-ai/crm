import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider, type ConnectorHost } from '@vibase/connector'
import { uuidv7 } from '@vibase/storage'
import { createConnectorHost, type ConnectorHostPorts } from '../connectors/host.js'
import { memoryObjectStore } from '../objects/store.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { nodeStreams } from '../test/streams.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CHN1124]] groups 2 and 3 (D7, D8): `connect` is given the host bound to its connector, and `connected` runs once after a connection commits, on every success and no failure. On a local D1 binding through
// `connections.create`, with a fixture connector whose handlers are spied.
let e: Engine
let now: Date
const SETTINGS: Record<string, Record<string, string>> = {}
const ports: ConnectorHostPorts = {
  settings: async (provider) => ({ ...(SETTINGS[provider] ?? {}) }),
  credential: async () => null,
  storeCredential: async () => {},
}
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  now = new Date('2026-12-01T10:00:00.000Z')
  for (const k of Object.keys(SETTINGS)) delete SETTINGS[k]
  connect.mockReset()
  connect.mockImplementation(accept)
  connected.mockReset()
  connected.mockResolvedValue(undefined)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

const BASE = 'https://vibase.test'
const OWN = '+14155550100'
const provider = defineProvider({ id: 'hookp' })
const otherProvider = defineProvider({ id: 'otherp' })
const connect = vi.fn<(input: any, host: ConnectorHost) => unknown>()
const connected = vi.fn<(connection: any, host: ConnectorHost) => unknown>()
const accept = async (input: { address: string; capabilities: string[] }) => ({
  account_id: `acct-${input.address}-${input.capabilities.join('+')}`,
  capabilities: input.capabilities,
})
const hooked = (over: Record<string, unknown> = {}) =>
  defineConnector({
    id: 'hooked',
    provider,
    channels: ['whatsapp'],
    capabilities: ['capture', 'send'],
    address_kind: 'phone',
    connect: ((input: unknown, host: ConnectorHost) => connect(input, host)) as never,
    connected: ((c: unknown, host: ConnectorHost) => connected(c, host)) as never,
    ...over,
  } as never)
const plain = () =>
  defineConnector({
    id: 'plain',
    provider: otherProvider,
    channels: ['whatsapp'],
    capabilities: ['capture'],
    address_kind: 'phone',
    connect: (async (input: { address: string; capabilities: string[] }) => accept(input)) as never,
  } as never)
const hostFor = (c: { id: string; provider: { id: string }; channels?: readonly string[] }) =>
  createConnectorHost(
    {
      binding: e.binding,
      organizationId: e.organizationId,
      objects: memoryObjectStore(),
      streams: nodeStreams(),
      clock: () => now,
      newId: () => uuidv7(now),
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      ports,
    },
    c,
  )
const app = (connectors = [hooked(), plain()]) =>
  createApp({
    storage: () => e.binding,
    userAuthenticator: fakeUserAuthenticator(),
    clock: () => now,
    newId: () => uuidv7(now),
    connectors,
    connectorHost: hostFor as never,
  })
const create = async (body: Record<string, unknown> = {}, via = app()) => {
  const token = mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: ['connections:read', 'connections:write'],
    kind: 'user',
  })
  const res = await via.request(`${BASE}/meta/v1/connections`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ connector: 'hooked', address: OWN, ...body }),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const live = async () => (await e.rows('connections')).filter((c) => c.deleted_at === null)

describe('group 2: connect is given its host (D7)', () => {
  it('reads its provider’s settings through the host, and a refusal for a missing one is a 422 with its code', async () => {
    connect.mockImplementation(async (input: any, host: ConnectorHost) => {
      const settings = await host.settings()
      if (!settings.api_key) return { refused: { code: 'api_key_missing', message: 'set the api key first' } }
      return { account_id: `acct-${settings.api_key}`, capabilities: input.capabilities }
    })
    const refused = await create()
    expect([refused.status, refused.body.error.code]).toEqual([422, 'api_key_missing'])
    expect(await live()).toEqual([])
    SETTINGS.hookp = { api_key: 'k1' }
    const ok = await create()
    expect(ok.status).toBe(201)
    expect(ok.body.account_id).toBe('acct-k1')
  })

  it('the host is bound to the connector: another provider’s settings are not visible', async () => {
    SETTINGS.hookp = { api_key: 'mine' }
    SETTINGS.otherp = { api_key: 'theirs', secret: 's' }
    let seen: Record<string, string> = {}
    connect.mockImplementation(async (input: any, host: ConnectorHost) => {
      seen = await host.settings()
      return accept(input)
    })
    expect((await create()).status).toBe(201)
    expect(seen).toEqual({ api_key: 'mine' })
  })

  it('the host lists this connector’s own connections with their account_id, and not another connector’s', async () => {
    const other = await create({ connector: 'plain', address: '+14155550111' })
    expect(other.status).toBe(201)
    const listed: unknown[] = []
    connect.mockImplementation(async (input: any, host: ConnectorHost) => {
      listed.push(...(await host.connections()))
      return accept(input)
    })
    const first = await create()
    expect(first.status).toBe(201)
    expect(listed).toEqual([])
    const second = await create({ address: '+14155550122' })
    expect(second.status).toBe(201)
    expect(listed).toEqual([
      {
        id: first.body.id,
        account_id: `acct-${OWN}-capture+send`,
        capabilities: ['capture', 'send'],
        address: OWN,
        status: 'active',
      },
    ])
  })
})

describe('group 3: connected runs once, after commit (D8)', () => {
  it('is called once on success with { id, account_id, address, capabilities } and a host bound to the connector', async () => {
    SETTINGS.hookp = { api_key: 'k' }
    SETTINGS.otherp = { api_key: 'not mine' }
    const heard: Array<{ rows: number; settings: Record<string, string>; listed: readonly unknown[] }> = []
    connected.mockImplementation(async (_c: unknown, host: ConnectorHost) => {
      heard.push({ rows: (await live()).length, settings: await host.settings(), listed: await host.connections() })
    })
    const res = await create({ capabilities: ['capture'] })
    expect(res.status).toBe(201)
    expect(connected).toHaveBeenCalledTimes(1)
    expect(connected.mock.calls[0]![0]).toEqual({
      id: res.body.id,
      account_id: `acct-${OWN}-capture`,
      address: OWN,
      capabilities: ['capture'],
    })
    // After the commit: the connection is there when the hook runs, and the host is this connector's.
    expect(heard).toHaveLength(1)
    expect(heard[0]!.rows).toBe(1)
    expect(heard[0]!.settings).toEqual({ api_key: 'k' })
    expect(heard[0]!.listed).toHaveLength(1)
  })

  it('a connector without the hook connects as before', async () => {
    const res = await create({ connector: 'plain', address: '+14155550133' })
    expect(res.status).toBe(201)
    expect(connected).not.toHaveBeenCalled()
  })

  describe('it is not called when the connect does not commit', () => {
    const refusals: Array<[string, () => Promise<{ status: number; body: any }>, number, string]> = [
      [
        'a connector refusal',
        async () => {
          connect.mockResolvedValue({ refused: { code: 'nope', message: 'no' } })
          return create()
        },
        422,
        'nope',
      ],
      [
        'already_connected',
        async () => {
          expect((await create()).status).toBe(201)
          connected.mockClear()
          return create()
        },
        409,
        'already_connected',
      ],
      [
        'capture_owned',
        async () => {
          expect((await create({ capabilities: ['capture'] })).status).toBe(201)
          connected.mockClear()
          return create({ capabilities: ['capture', 'send'] })
        },
        409,
        'capture_owned',
      ],
      [
        'purge_in_progress',
        async () => {
          await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('hookp')").run()
          const identity = await e.insert('identities', {
            kind: 'phone',
            value: '+14155550177',
            contact_id: null,
            own: true,
          })
          const gone = await e.insert('connections', {
            provider: 'hookp',
            connector: 'hooked',
            capabilities: ['send'],
            account_id: `acct-${OWN}-capture+send`,
            identity_id: identity.id,
            owner_id: e.userId,
            status: 'active',
            granted_scopes: [],
            connected_at: '2026-10-22T08:00:00.000Z',
            deleted_at: '2026-10-23T08:00:00.000Z',
          })
          await e.insert('connection_purges', {
            connection_id: gone.id,
            provider: 'hookp',
            account_id: `acct-${OWN}-capture+send`,
            mailbox: OWN,
            status: 'queued',
          })
          return create()
        },
        409,
        'purge_in_progress',
      ],
      [
        'connector_failed',
        async () => {
          connect.mockRejectedValue(new Error('provider said: secret text'))
          vi.spyOn(console, 'error').mockImplementation(() => undefined)
          return create()
        },
        502,
        'connector_failed',
      ],
    ]
    for (const [name, make, status, code] of refusals)
      it(`${name}: ${status} ${code}, and the hook is never called`, async () => {
        const res = await make()
        expect([res.status, res.body.error.code]).toEqual([status, code])
        expect(connected).not.toHaveBeenCalled()
      })
  })

  it('a unit that drifts and is planned afresh calls the hook once, for the committed plan', async () => {
    const contact = await e.insert('contacts', { name: 'Dana' })
    const held = await e.insert('identities', { kind: 'phone', value: OWN, contact_id: contact.id, own: false })
    e.betweenPlanAndCommit(
      async () => void (await e.update('identities', String(held.id), { updated_at: '2026-11-30T08:00:00.000Z' })),
    )
    const res = await create()
    expect(res.status).toBe(201)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(connected).toHaveBeenCalledTimes(1)
    expect(connected.mock.calls[0]![0]).toMatchObject({ id: res.body.id })
  })

  it('a throw logs the class name only, with no message text, and the connection stays: 201 and the row is present', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    class BackfillError extends Error {
      override name = 'BackfillError'
    }
    connected.mockRejectedValue(new BackfillError('token tok_live_123 rejected'))
    const res = await create()
    expect(res.status).toBe(201)
    expect(await live()).toHaveLength(1)
    const lines = log.mock.calls.map((c) => c.join(' '))
    expect(lines).toContain('[connector] hooked: connected failed (BackfillError)')
    expect(lines.join('\n')).not.toContain('tok_live_123')
  })
})
