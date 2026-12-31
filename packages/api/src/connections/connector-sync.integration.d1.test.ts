import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { uuidv7 } from '@vibase/storage'
import { ScopeSet } from '../scopes.js'
import { connectMailbox } from './connect-mailbox.js'
import { dmConnector } from '../test/dm-connector.js'
import { openConnectorKit, type ConnectorKit } from '../test/connector-kit.js'
import type { Actor } from '../test/action-kit.js'

// [[CHN1178]] groups 1 to 3 (D4, D6): `connections.sync` on a connector connection, its refusals, and `syncing` for it. Fixture connectors are plain declarations; the kit's app has no Gmail configuration.
let k: ConnectorKit
let agent: Actor
const sync = vi.fn<(connection: any, host: any) => unknown>()
const mail = (id: string, over: Record<string, unknown> = {}) =>
  defineConnector({
    id,
    provider: defineProvider({ id }),
    channels: ['email'],
    capabilities: ['capture', 'send'],
    connect: ({ address, capabilities }: { address: string; capabilities: string[] }) => ({
      account_id: address,
      capabilities,
    }),
    ...over,
  } as never)
const syncable = mail('syncfix', { sync: ((c: unknown, h: unknown) => sync(c, h)) as never })
const plain = mail('plainfix')
const phone = dmConnector({ sync: ((c: unknown, h: unknown) => sync(c, h)) as never })
const post = (id: string, who: Actor = k.owner) => k.call(who, 'POST', `/meta/v1/connections/${id}/sync`)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const streamOf = async (id: string) => (await k.rows('connection_sync_streams', 'connection_id = ?', id))[0]

beforeAll(async () => {
  k = await openConnectorKit({ connectors: [syncable, plain, phone] })
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  await k.d1.prepare("delete from connection_providers where provider <> 'google'").run()
  sync.mockReset()
  sync.mockResolvedValue(undefined)
  agent = await k.actor('bot', 'agent', ['connections:read', 'connections:write'])
})

describe('CHN1178 group 1: connections.sync on a connector connection', () => {
  it('answers 202, creates the mail row, and calls sync once after commit with the connection and the bound host', async () => {
    const id = await k.connect(syncable, 'a@sync.test')
    expect(await streamOf(id)).toBeUndefined()
    const events = (await k.events()).length
    const res = await post(id)
    expect(res.status).toBe(202)
    expect(res.body.requested_at).toBe(k.now().toISOString())
    expect((await streamOf(id))!.sync_requested_at).toBe(k.now().toISOString())
    expect((await k.events()).length).toBe(events)
    expect(sync).toHaveBeenCalledTimes(1)
    const [connection, host] = sync.mock.calls[0]!
    expect(connection).toEqual({ id, account_id: 'a@sync.test', capabilities: ['capture', 'send'] })
    expect(await host.connections()).toEqual([expect.objectContaining({ id })])
  })

  it('updates the row when one exists, at the request time', async () => {
    const id = await k.connect(syncable, 'b@sync.test')
    await post(id)
    k.setNow(new Date(k.now().getTime() + 60_000))
    expect((await post(id)).status).toBe(202)
    expect(await k.rows('connection_sync_streams', 'connection_id = ?', id)).toHaveLength(1)
    expect((await streamOf(id))!.sync_requested_at).toBe(k.now().toISOString())
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('syncs a phone connector the same way', async () => {
    const id = await k.connect(phone, '+15551230000')
    expect((await post(id)).status).toBe(202)
    expect(sync).toHaveBeenCalledTimes(1)
  })
})

describe('CHN1178 group 2: the refusals', () => {
  it('an agent is refused 403 user_required and sync is never called', async () => {
    const id = await k.connect(syncable, 'c@sync.test')
    expect(refusal(await post(id, agent))).toEqual([403, 'user_required'])
    expect(sync).not.toHaveBeenCalled()
    expect(await streamOf(id)).toBeUndefined()
  })
  it('an unknown connection is 404', async () => {
    expect(refusal(await post('0190f0f0-0000-7000-8000-000000000000'))).toEqual([404, 'not_found'])
  })
  it('a disconnected connection is 404', async () => {
    const id = await k.connect(syncable, 'd@sync.test')
    await k.d1.prepare('update connections set deleted_at = ? where id = ?').bind(k.now().toISOString(), id).run()
    expect(refusal(await post(id))).toEqual([404, 'not_found'])
  })
  it('a connector without sync is 409 connection_not_syncable and records nothing', async () => {
    const id = await k.connect(plain, 'e@plain.test')
    expect(refusal(await post(id))).toEqual([409, 'connection_not_syncable'])
    expect(await streamOf(id)).toBeUndefined()
  })
  it('a connection whose connector is not installed is 409 connection_not_syncable', async () => {
    const id = await k.connect(syncable, 'f@sync.test')
    await k.d1.prepare("insert or ignore into connection_providers (provider) values ('gone')").run()
    await k.d1.prepare("update connections set connector = 'gone', provider = 'gone' where id = ?").bind(id).run()
    expect(refusal(await post(id))).toEqual([409, 'connection_not_syncable'])
  })
  it.each(['reauth_required', 'suspended'])(
    'a %s connection is 409 connection_inactive and sync is not called',
    async (status) => {
      const id = await k.connect(syncable, `g-${status}@sync.test`)
      await k.d1.prepare('update connections set status = ? where id = ?').bind(status, id).run()
      expect(refusal(await post(id))).toEqual([409, 'connection_inactive'])
      expect(sync).not.toHaveBeenCalled()
      expect(await streamOf(id)).toBeUndefined()
    },
  )
  it('names connection_not_syncable before connection_inactive', async () => {
    const id = await k.connect(plain, 'h@plain.test')
    await k.d1.prepare("update connections set status = 'reauth_required' where id = ?").bind(id).run()
    expect(refusal(await post(id))).toEqual([409, 'connection_not_syncable'])
  })
  it('a sync that throws answers 503 sync_unavailable, logs the class and keeps the request', async () => {
    const id = await k.connect(syncable, 'i@sync.test')
    sync.mockRejectedValue(new TypeError('boom secret'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await post(id)
    expect(refusal(res)).toEqual([503, 'sync_unavailable'])
    expect((await streamOf(id))!.sync_requested_at).toBe(k.now().toISOString())
    expect(log.mock.calls.flat().join(' ')).toContain('TypeError')
    expect(log.mock.calls.flat().join(' ')).not.toContain('secret')
    log.mockRestore()
  })
  it('a Google connection in a deployment without Gmail answers 501 provider_not_configured; an unknown id is 404 first (D4: the connection is read before the configuration)', async () => {
    const env = {
      actor: { id: k.owner.id, kind: 'user' as const },
      organizationId: k.organizationId,
      scopes: ScopeSet.parse(k.owner.scopes),
      now: k.now(),
      newId: () => uuidv7(),
      randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
    }
    const g = await connectMailbox({ binding: k.binding, credentials: k.credentials }, env, {
      google_sub: 'sub-g',
      mailbox: 'g@example.test',
      own_addresses: ['g@example.test'],
      granted_scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      sealed: 'fake-encrypted-token',
      key_version: 1,
      cursor: '1000',
    })
    expect(refusal(await post(g.connection_id))).toEqual([501, 'provider_not_configured'])
    expect(refusal(await post('0190f0f0-0000-7000-8000-000000000001'))).toEqual([404, 'not_found'])
    expect(sync).not.toHaveBeenCalled()
  })
  it('a deployment without Gmail configured still syncs a connector connection (202)', async () => {
    const id = await k.connect(syncable, 'j@sync.test')
    expect((await post(id)).status).toBe(202)
  })
})

describe('CHN1178 group 3: syncing for a connector connection', () => {
  const read = async (id: string) => (await k.call(k.owner, 'GET', `/meta/v1/connections/${id}`)).body.syncing
  const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()
  it('is true after a request, false after a recorded outcome, true again after a later request, false once the window passes', async () => {
    const id = await k.connect(syncable, 'k@sync.test')
    k.setNow(new Date())
    await post(id)
    expect(await read(id)).toBe(true)
    // T1: the connector records success (host.recordSync ok sets last_success_at and last_synced_at)
    await k.d1
      .prepare('update connection_sync_streams set last_success_at = ?, last_synced_at = ? where connection_id = ?')
      .bind(iso(5_000), iso(5_000), id)
      .run()
    expect(await read(id)).toBe(false)
    k.setNow(new Date(Date.now() + 10_000))
    await post(id)
    expect(await read(id)).toBe(true)
    // no outcome ever: the window of 5 minutes passes
    await k.d1
      .prepare('update connection_sync_streams set sync_requested_at = ? where connection_id = ?')
      .bind(iso(-6 * 60_000), id)
      .run()
    expect(await read(id)).toBe(false)
  })
  it('a recorded failure later than the request turns it false', async () => {
    const id = await k.connect(syncable, 'l@sync.test')
    k.setNow(new Date())
    await post(id)
    expect(await read(id)).toBe(true)
    await k.d1
      .prepare(
        "update connection_sync_streams set last_error_code = 'x_failed', last_error_at = ? where connection_id = ?",
      )
      .bind(iso(5_000), id)
      .run()
    expect(await read(id)).toBe(false)
  })
})
