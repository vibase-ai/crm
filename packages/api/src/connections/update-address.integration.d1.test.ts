import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider, type SendInput, type SendOutcome } from '@vibase/connector'
import { uuidv7 } from '@vibase/storage'
import { connectMailbox } from './connect-mailbox.js'
import { ScopeSet } from '../scopes.js'
import { dmConnector } from '../test/dm-connector.js'
import { openConnectorKit, type ConnectorKit } from '../test/connector-kit.js'
import type { Actor } from '../test/action-kit.js'

// [[CHN1163]] groups 1 and 2 ([[CHN211]] D29, D30's address half, 1163.4): `connections.update` takes `address` on a connector connection addressed by email, over two email connectors and a phone one. Fixtures are connections made through
// `connections.create` (the kit's `connect`); the Google connection is made by the Google connect unit.
let k: ConnectorKit
let other: Actor
const send = vi.fn<(input: SendInput) => Promise<SendOutcome>>()
const email = (id: string) =>
  defineConnector({
    id,
    provider: defineProvider({ id }),
    channels: ['email'],
    capabilities: ['capture', 'send'],
    connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
    send: ((input: SendInput) => send(input)) as never,
  })
const outlookLike = email('outlookfix')
const secondEmail = email('mailfix')
const phone = dmConnector()
const connectors = [outlookLike, secondEmail, phone]
const OLD = 'outlook_abc@outlook.test'
const NEW = 'real.name@outlook.test'

beforeAll(async () => {
  k = await openConnectorKit({ connectors })
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  await k.d1.prepare("delete from connection_providers where provider <> 'google'").run()
  send.mockReset()
  send.mockResolvedValue({ kind: 'sent', result: { provider_message_id: 'p1' } })
  other = await k.actor('other', 'user', ['connections:read', 'connections:write'])
})

const patch = (id: string, body: unknown, who: Actor = k.owner) =>
  k.call(who, 'PATCH', `/meta/v1/connections/${id}`, body)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const connection = async (id: string) => (await k.rows('connections', 'id = ?', id))[0]!
const identityOf = async (id: string) => (await k.rows('identities', 'id = ?', (await connection(id)).identity_id))[0]!
const identityByValue = async (value: string) => (await k.rows('identities', 'value = ?', value))[0]
const updated = async (id: string) => (await k.events('connection.updated')).filter((e: any) => e.resource_id === id)
const identityEvents = async () =>
  (await k.events()).filter((e: any) => String(e.type).startsWith('identity.') && e.type !== 'identity.deleted')
const googleConnection = async (address = 'owner@example.test') => {
  const env = {
    actor: { id: k.owner.id, kind: 'user' as const },
    organizationId: k.organizationId,
    scopes: ScopeSet.parse(k.owner.scopes),
    now: k.now(),
    newId: () => uuidv7(),
    randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  }
  return (
    await connectMailbox({ binding: k.binding, credentials: k.credentials }, env, {
      google_sub: `sub-${address}`,
      mailbox: address,
      own_addresses: [address],
      granted_scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
      sealed: 'fake-encrypted-token',
      key_version: 1,
      cursor: '1000',
    })
  ).connection_id
}

describe('group 1: the correction writes one unit (D29)', () => {
  it('a new address with no identity: a new own identity, the old one live and own, identity.created and one connection.updated naming both', async () => {
    const id = await k.connect(outlookLike, OLD)
    const oldIdentity = (await connection(id)).identity_id
    const before = (await identityEvents()).length
    const res = await patch(id, { address: NEW })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const now = await identityOf(id)
    expect(now).toMatchObject({ kind: 'email', value: NEW, own: true })
    expect(now.id).not.toBe(oldIdentity)
    expect(res.body.identity_id).toBe(now.id)
    expect(await k.rows('identities', 'id = ?', oldIdentity)).toMatchObject([{ own: true, deleted_at: null }])
    const events = (await identityEvents()).slice(before)
    expect(events.map((e: any) => e.type)).toEqual(['identity.created'])
    const ups = await updated(id)
    const last: any = ups[ups.length - 1]
    expect(last.before.identity_id).toBe(oldIdentity)
    expect(last.after.identity_id).toBe(now.id)
    expect(ups).toHaveLength(1)
  })

  it('an address on a contact’s identity moves to own with identity.updated; the contact stays live', async () => {
    const id = await k.connect(outlookLike, OLD)
    const made = await k.call(k.owner, 'POST', '/api/v1/contacts', { name: 'Real Name' })
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const ident = await k.call(k.owner, 'POST', '/api/v1/identities', {
      contact_id: made.body.id,
      kind: 'email',
      value: NEW,
    })
    expect(ident.status, JSON.stringify(ident.body)).toBe(201)
    const before = (await identityEvents()).length
    expect((await patch(id, { address: NEW })).status).toBe(200)
    const now = await identityOf(id)
    expect(now).toMatchObject({ id: ident.body.id, value: NEW, own: true, contact_id: null })
    expect((await identityEvents()).slice(before).map((e: any) => e.type)).toEqual(['identity.updated'])
    expect((await k.rows('contacts', 'id = ?', made.body.id))[0]).toMatchObject({ deleted_at: null })
  })

  it('an address that is already own is reused with no identity event; the same address again changes nothing about the identity', async () => {
    const id = await k.connect(outlookLike, OLD)
    const spare = await k.connect(secondEmail, NEW, ['send'])
    const spareIdentity = (await connection(spare)).identity_id
    const before = (await identityEvents()).length
    expect((await patch(id, { address: NEW })).status).toBe(200)
    expect((await connection(id)).identity_id).toBe(spareIdentity)
    expect((await identityEvents()).length).toBe(before)
    expect((await patch(id, { address: NEW })).status).toBe(200)
    expect((await connection(id)).identity_id).toBe(spareIdentity)
    expect((await identityEvents()).length).toBe(before)
    // the old address is still an own identity (history; inbound mail to it still reads as own)
    expect((await identityByValue(OLD))?.own).toBe(true)
  })

  it('the address is normalised as the identity normaliser does', async () => {
    const id = await k.connect(outlookLike, OLD)
    expect((await patch(id, { address: '  Real.Name@Outlook.TEST ' })).status).toBe(200)
    expect((await identityOf(id)).value).toBe(NEW)
  })

  it('an address sent with another setting is saved with it in one event', async () => {
    const id = await k.connect(outlookLike, OLD)
    const res = await patch(id, { address: NEW, contact_creation: 'none' })
    expect(res.status).toBe(200)
    expect(res.body.contact_creation).toBe('none')
    expect(await updated(id)).toHaveLength(1)
  })

  it('a send authorised at the old address and executed after the correction is not sent; one authorised after carries the new address as post.from', async () => {
    const id = await k.connect(outlookLike, OLD)
    const writer = await k.actor('writer', 'agent', ['messages:write', 'messages:read'])
    const body = { connection_id: id, mode: 'new', subject: 'Hi', to: ['r@example.test'], body: 'b' }
    const first = await k.call(writer, 'POST', '/api/v1/messages/send', { ...body, idempotency_key: 'k-old' })
    expect(first.status).toBe(202)
    expect((await patch(id, { address: NEW })).status).toBe(200)
    await k.runDue()
    expect(send).not.toHaveBeenCalled()
    expect((await k.rows('action_executions', 'id = ?', first.body.id))[0]!.status).not.toBe('done')
    const second = await k.call(writer, 'POST', '/api/v1/messages/send', { ...body, idempotency_key: 'k-new' })
    expect(second.status).toBe(202)
    await k.runDue()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0].post.from).toBe(NEW)
  })

  describe('drift: each commit guard of the unit', () => {
    it('the row stamp: a settings change between plan and commit is read by the second plan, so the event’s before is what was there', async () => {
      const id = await k.connect(outlookLike, OLD)
      k.beforeCommit(async () => {
        await k.d1
          .prepare("update connections set contact_creation = 'none', updated_at = ? where id = ?")
          .bind('2026-12-31T10:00:00.000Z', id)
          .run()
      })
      expect((await patch(id, { address: NEW })).status).toBe(200)
      const ups = await updated(id)
      const last: any = ups[ups.length - 1]
      expect(last.before.contact_creation).toBe('none')
      expect((await identityOf(id)).value).toBe(NEW)
    })

    it('the identity event: an identity that changed between plan and commit is planned again and still gets its event', async () => {
      const id = await k.connect(outlookLike, OLD)
      const made = await k.call(k.owner, 'POST', '/api/v1/contacts', { name: 'Real Name' })
      const ident = await k.call(k.owner, 'POST', '/api/v1/identities', {
        contact_id: made.body.id,
        kind: 'email',
        value: NEW,
      })
      const before = (await identityEvents()).length
      k.beforeCommit(async () => {
        await k.d1
          .prepare('update identities set updated_at = ? where id = ?')
          .bind('2026-12-31T10:00:00.000Z', ident.body.id)
          .run()
      })
      expect((await patch(id, { address: NEW })).status).toBe(200)
      expect((await connection(id)).identity_id).toBe(ident.body.id)
      expect((await identityOf(id)).own).toBe(true)
      expect((await identityEvents()).slice(before).map((e: any) => e.type)).toEqual(['identity.updated'])
    })

    it('the capture guard: a same-provider connection that took the address between plan and commit refuses capture_owned and writes nothing', async () => {
      const id = await k.connect(outlookLike, OLD)
      const spare = await k.connect(secondEmail, NEW, ['send'])
      const spareIdentity = (await connection(spare)).identity_id
      const oldIdentity = (await connection(id)).identity_id
      const before = (await k.events()).length
      k.beforeCommit(async () => {
        await k.d1
          .prepare(
            "update connections set provider = 'outlookfix', connector = 'outlookfix', capabilities = '[\"capture\"]' where id = ?",
          )
          .bind(spare)
          .run()
      })
      const res = await patch(id, { address: NEW })
      expect(refusal(res)).toEqual([409, 'capture_owned'])
      expect((await connection(id)).identity_id).toBe(oldIdentity)
      expect(spareIdentity).toBeTruthy()
      expect((await k.events()).length).toBe(before)
    })
  })
})

describe('group 2: the refusals (D29, 1163.4)', () => {
  it('a Google connection and a phone-addressed connector connection refuse an address with address_not_editable, and are untouched', async () => {
    const google = await googleConnection()
    const dm = await k.connect(phone, '+15551234567')
    for (const id of [google, dm]) {
      const was = (await connection(id)).identity_id
      const res = await patch(id, { address: NEW })
      expect(refusal(res), id).toEqual([409, 'address_not_editable'])
      expect(res.body.error.message).toMatch(/address/)
      expect((await connection(id)).identity_id).toBe(was)
    }
    expect(await updated(google)).toEqual([])
  })

  it('a malformed address is 400 validation_error naming address, on both email connectors', async () => {
    for (const c of [outlookLike, secondEmail]) {
      const id = await k.connect(c, `${c.id}@x.test`)
      for (const bad of ['not-an-email', '', 5, null]) {
        const res = await patch(id, { address: bad })
        expect(refusal(res), JSON.stringify(bad)).toEqual([400, 'validation_error'])
        expect(res.body.error.message).toMatch(/address/)
      }
      expect(await updated(id)).toEqual([])
    }
  })

  it('works on a second email connector too, not only the first', async () => {
    const id = await k.connect(secondEmail, OLD)
    expect((await patch(id, { address: NEW })).status).toBe(200)
    expect((await identityOf(id)).value).toBe(NEW)
  })

  it('capture_owned: a live capturing connection of the same provider at that address refuses; another provider’s does not; a non-capturing connection is not guarded', async () => {
    const owner = await k.connect(outlookLike, NEW)
    const mine = await k.connect(outlookLike, OLD)
    expect(refusal(await patch(mine, { address: NEW }))).toEqual([409, 'capture_owned'])
    expect((await connection(mine)).identity_id).not.toBe((await connection(owner)).identity_id)
    // another provider holds the address and captures: not a refusal
    const second = await k.connect(secondEmail, 'taken@outlook.test')
    const mineToo = await k.connect(outlookLike, 'else@outlook.test')
    expect((await patch(second, { address: NEW })).status).toBe(200)
    expect((await patch(mineToo, { address: 'taken@outlook.test' })).status).toBe(200)
    // a connection that does not capture is not guarded
    const quiet = await k.connect(outlookLike, 'quiet@outlook.test', ['send'])
    expect((await patch(quiet, { address: NEW })).status).toBe(200)
  })

  it('an agent is 403 user_required, someone else’s is 403 not_connection_owner, an unknown id is 404, in the order of CHN406 D6', async () => {
    const id = await k.connect(outlookLike, OLD)
    const agent = await k.actor('a1', 'agent', ['connections:write', 'connections:read'])
    expect(refusal(await patch(id, { address: NEW }, agent))).toEqual([403, 'user_required'])
    expect(refusal(await patch(id, { address: 'bad' }, agent))).toEqual([403, 'user_required'])
    expect(refusal(await patch(id, { address: NEW }, other))).toEqual([403, 'not_connection_owner'])
    // the body is checked before the connection, the owner before the address's own refusals
    expect(refusal(await patch(id, { address: 'bad' }, other))).toEqual([400, 'validation_error'])
    const google = await googleConnection()
    expect(refusal(await patch(google, { address: NEW }, other))).toEqual([403, 'not_connection_owner'])
    expect(refusal(await patch(uuidv7(), { address: NEW }))).toEqual([404, 'not_found'])
    expect(refusal(await patch(id, { address: NEW, owner_id: other.id }))).toEqual([400, 'validation_error'])
    expect((await identityOf(id)).value).toBe(OLD)
  })
})
