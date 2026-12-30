import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { memoryObjectStore } from '../objects/store.js'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { nodeStreams } from '../test/streams.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { ConnectorHostError, createConnectorHost, type ConnectorHostPorts } from './host.js'

// [[CHN1150]] groups 1, 3, 4 and 5 (D2-D4): the reason a connector gives `host.setStatus` is stored in the status change's unit, as the connection's `mail` stream row, and read back as `last_error_code`.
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
      clock: () => NOW,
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
const OLD_AT = '2026-12-01T00:00:00.000Z'
const withRow = (id: string, code: string | null = 'old_code') =>
  e.insert('connection_sync_streams', {
    connection_id: id,
    stream: 'mail',
    last_error_code: code,
    last_error_at: code === null ? null : OLD_AT,
  })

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
const statusOf = async (id: string) => (await e.rows('connections')).find((r) => r.id === id)!.status
const codeOf = async (id: string) => {
  const one = await get(`/meta/v1/connections/${id}`)
  expect(one.status, JSON.stringify(one.body)).toBe(200)
  return one.body.last_error_code
}

describe('CHN1150 group 1: a reason is a code (D3)', () => {
  const refused: Array<[string, string]> = [
    ['an empty string', ''],
    ['an uppercase code', 'Zernio_key_rejected'],
    ['a code with a space', 'key rejected'],
    ['a code with a hyphen', 'key-rejected'],
    ['a leading digit', '1key_rejected'],
    ['65 characters', `a${'b'.repeat(64)}`],
    ['a message carrying a key-like string', 'Zernio said: invalid key sk_live_0123456789abcdef'],
  ]
  it.each(refused)(
    '%s is refused invalid_reason with the status, the stream rows and the events unchanged',
    async (_n, reason) => {
      const id = await seed('active')
      await withRow(id)
      const before = { streams: await streams(id), events: (await e.events()).length }
      const err = await host()
        .setStatus(id, 'reauth_required', reason)
        .then(
          () => null,
          (x) => x,
        )
      expect(err).toBeInstanceOf(ConnectorHostError)
      expect(err.code).toBe('invalid_reason')
      expect(await statusOf(id)).toBe('active')
      expect(await streams(id)).toEqual(before.streams)
      expect((await e.events()).length).toBe(before.events)
    },
  )

  it('a refused reason on a connection with no row creates no row', async () => {
    const id = await seed('active')
    await expect(host().setStatus(id, 'reauth_required', 'Bad Reason')).rejects.toMatchObject({
      code: 'invalid_reason',
    })
    expect(await streams(id)).toEqual([])
  })

  it('64 characters and no reason are accepted', async () => {
    const a = await seed('active')
    const b = await seed('active')
    const code = `z${'a'.repeat(63)}`
    expect(code).toHaveLength(64)
    await host().setStatus(a, 'reauth_required', code)
    await host().setStatus(b, 'suspended')
    expect(await statusOf(a)).toBe('reauth_required')
    expect(await statusOf(b)).toBe('suspended')
    expect(await codeOf(a)).toBe(code)
  })

  it('the order of refusals: invalid_status, then invalid_reason, then connection_not_found', async () => {
    const id = await seed('active')
    await expect(host().setStatus(id, 'closed' as never, 'Bad Reason')).rejects.toMatchObject({
      code: 'invalid_status',
    })
    await expect(host().setStatus(uuidv7(NOW), 'suspended', 'Bad Reason')).rejects.toMatchObject({
      code: 'invalid_reason',
    })
  })
})

describe('CHN1150 group 3: the reason is stored and read back (D1, D2)', () => {
  it('a connection with no mail row: connections.get and connections.list?status=reauth_required return the code', async () => {
    const id = await seed('active')
    expect(await streams(id)).toEqual([])
    await host().setStatus(id, 'reauth_required', 'zernio_key_rejected')
    expect(await codeOf(id)).toBe('zernio_key_rejected')
    const list = await get('/meta/v1/connections?status=reauth_required')
    expect(list.status, JSON.stringify(list.body)).toBe(200)
    expect(list.body.data.map((c: any) => [c.id, c.last_error_code])).toEqual([[id, 'zernio_key_rejected']])
    const rows = await streams(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      stream: 'mail',
      last_error_code: 'zernio_key_rejected',
      last_error_at: NOW.toISOString(),
      created_by: e.userId,
    })
  })

  it('a connection whose mail row holds an older code: the row is updated, not duplicated', async () => {
    const id = await seed('active')
    await withRow(id, 'older_code')
    await host().setStatus(id, 'reauth_required', 'zernio_account_needs_reconnection')
    expect(await codeOf(id)).toBe('zernio_account_needs_reconnection')
    expect(await streams(id)).toHaveLength(1)
  })
})

describe('CHN1150 group 4: the reason is written in the status change’s unit (D2)', () => {
  it('a change whose stamp guard drifts on every retry leaves neither the status nor the reason, and no event', async () => {
    const id = await seed('active')
    const eventsBefore = (await e.events()).length
    let drifts = 0
    const drift = async () => {
      drifts++
      await e
        .d1!.prepare('update connections set updated_at = ? where id = ?')
        .bind(`2026-12-30T11:00:0${drifts}.000Z`, id)
        .run()
      e.betweenPlanAndCommit(drift)
    }
    e.betweenPlanAndCommit(drift)
    await expect(host().setStatus(id, 'reauth_required', 'zernio_key_rejected')).rejects.toBeDefined()
    expect(drifts).toBeGreaterThanOrEqual(2)
    expect(await statusOf(id)).toBe('active')
    expect(await streams(id)).toEqual([])
    expect((await e.events()).length).toBe(eventsBefore)
  })

  it('a successful change emits exactly one connection.updated, and neither side of it carries last_error_code', async () => {
    const id = await seed('active')
    const before = (await e.events()).length
    await host().setStatus(id, 'reauth_required', 'zernio_key_rejected')
    const events = (await e.events()).slice(before)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'connection.updated', resource_id: id })
    expect(JSON.stringify(events[0])).not.toContain('last_error_code')
    expect(JSON.stringify(events[0])).not.toContain('zernio_key_rejected')
  })
})

describe('CHN1150 group 5: clearing, no reason and no change (D2, D4)', () => {
  it('a move to active clears last_error_code and last_error_at', async () => {
    const id = await seed('reauth_required')
    await withRow(id, 'zernio_key_rejected')
    await host().setStatus(id, 'active')
    expect(await statusOf(id)).toBe('active')
    expect(await codeOf(id)).toBeNull()
    expect((await streams(id))[0]).toMatchObject({ last_error_code: null, last_error_at: null })
  })

  it('a move to active with a reason given still clears it', async () => {
    const id = await seed('reauth_required')
    await withRow(id, 'zernio_key_rejected')
    await host().setStatus(id, 'active', 'ignored_reason')
    expect((await streams(id))[0]).toMatchObject({ last_error_code: null, last_error_at: null })
  })

  it('a move to active on a connection with no row writes no row', async () => {
    const id = await seed('reauth_required')
    await host().setStatus(id, 'active')
    expect(await streams(id)).toEqual([])
  })

  it('a non-active move with no reason replaces an older code with null and stamps the change time', async () => {
    const id = await seed('active')
    await withRow(id, 'older_code')
    await host().setStatus(id, 'suspended')
    expect(await statusOf(id)).toBe('suspended')
    expect(await codeOf(id)).toBeNull()
    expect((await streams(id))[0]).toMatchObject({ last_error_code: null, last_error_at: NOW.toISOString() })
  })

  it('a same-status call with a new reason changes no stream row and emits no event', async () => {
    const id = await seed('reauth_required')
    await withRow(id, 'older_code')
    const before = { streams: await streams(id), events: (await e.events()).length }
    await host().setStatus(id, 'reauth_required', 'newer_code')
    expect(await streams(id)).toEqual(before.streams)
    expect((await e.events()).length).toBe(before.events)
    expect(await codeOf(id)).toBe('older_code')
  })

  it('a same-status call with no row writes no row', async () => {
    const id = await seed('reauth_required')
    await host().setStatus(id, 'reauth_required', 'some_code')
    expect(await streams(id)).toEqual([])
  })
})
