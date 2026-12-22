import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { createApp } from '../rest/app.js'
import { memoryObjectStore, type ObjectStore } from '../objects/store.js'
import { DM_ID, DM_PROVIDER, dmConnector } from '../test/dm-connector.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { nodeStreams } from '../test/streams.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { createConnectorHost, type ConnectorHostPorts } from './host.js'

// [[CHN213]] D4 (#142) and D6, groups 4, 5 and 8: a connector's message names its channel, the pipeline takes the channel from the port, and a DM connection's contact policy comes from its connector. On a local D1
// binding with the real pipeline; the connections are made through `connections.create` with the fixture DM connector, never inserted.
let e: Engine
let objects: ObjectStore & { list(prefix: string): Promise<string[]> }
const ports: ConnectorHostPorts = {
  settings: async () => ({}),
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
  await e
    .d1!.prepare(`insert or ignore into connection_providers (provider) values ('${DM_PROVIDER}'), ('mailp')`)
    .run()
  objects = memoryObjectStore()
})
afterEach(async () => {
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

const NOW = new Date('2026-12-01T10:00:00.000Z')
const OWN = '+14155550100'
const THEM = '+14155550199'
const BASE = 'https://vibase.test'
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
const hostFor = (channels: readonly string[] | undefined = ['whatsapp'], id = DM_ID) =>
  createConnectorHost(deps(), { id, provider: { id: id === DM_ID ? DM_PROVIDER : 'mailp' }, channels })

const app = () =>
  createApp({
    storage: () => e.binding,
    userAuthenticator: fakeUserAuthenticator(),
    clock: () => NOW,
    newId: () => uuidv7(NOW),
    connectors: [dmConnector()],
  })
const asOwner = (scopes = ['connections:read', 'connections:write']) =>
  mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes, kind: 'user' })
const api = async (method: string, path: string, body?: unknown) => {
  const res = await app().request(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${asOwner()}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
/** A DM connection through the real `connections.create`. */
async function connectDm(address = OWN) {
  const res = await api('POST', '/meta/v1/connections', { connector: DM_ID, address })
  expect(res.status).toBe(201)
  return res.body as { id: string; contact_creation: string }
}
/** A mail connection of a second, mail connector (a direct insert: this file proves the DM side). */
async function seedMailConnection(address = 'own@mail.test', id = 'mailer') {
  const identity = await e.insert('identities', { kind: 'email', value: address, contact_id: null, own: true })
  return e.insert('connections', {
    provider: 'mailp',
    connector: id,
    capabilities: ['capture', 'send'],
    account_id: `acct-${address}`,
    identity_id: identity.id,
    owner_id: e.userId,
    status: 'active',
    granted_scopes: [],
    connected_at: '2026-10-22T08:00:00.000Z',
  })
}

const bytes = (text: string) => new TextEncoder().encode(text)
function dm(id: string, over: Record<string, unknown> = {}) {
  return {
    provider_message_id: id,
    provider_thread_id: `conv-${id}`,
    external_id: `wamid.${id}`,
    in_reply_to: null,
    thread_hints: [],
    occurred_at: '2026-12-01T09:00:00.000Z',
    subject: null,
    participants: [
      { kind: 'phone', value: THEM, name: 'Dana', role: 'from' },
      { kind: 'phone', value: OWN, role: 'to' },
    ],
    sent_by_connection: false,
    text: `Hello ${id}`,
    attachments: [],
    original: { bytes: bytes(`{"id":"${id}"}`), ext: 'json', content_type: 'application/json' },
    ...over,
  }
}
function mail(id: string, over: Record<string, unknown> = {}) {
  return {
    provider_message_id: id,
    provider_thread_id: `thread-${id}`,
    external_id: `<${id}@mail.test>`,
    in_reply_to: null,
    thread_hints: [],
    occurred_at: '2026-12-01T09:00:00.000Z',
    subject: `Subject ${id}`,
    participants: [
      { kind: 'email', value: 'ann@example.test', name: 'Ann', role: 'from' },
      { kind: 'email', value: 'own@mail.test', role: 'to' },
    ],
    sent_by_connection: false,
    text: `Body of ${id}`,
    attachments: [],
    original: { bytes: bytes(`raw ${id}`), ext: 'eml', content_type: 'message/rfc822' },
    ...over,
  }
}
const eventTypes = async () => (await e.rows('events')).map((r) => String(r.type))

describe('CHN213 group 4: the message names its channel at the host (D4)', () => {
  it('a one-channel connector defaults the message to that channel', async () => {
    const c = await connectDm()
    const res = await hostFor().capture(c.id, [dm('m1')])
    expect(res).toEqual({ captured: 1, existing: 0, skipped: 0 })
    expect((await e.rows('messages')).map((r) => r.channel)).toEqual(['whatsapp'])
  })

  it('a connector carrying email and whatsapp refuses a message that names no channel', async () => {
    const c = await connectDm()
    await expect(hostFor(['email', 'whatsapp']).capture(c.id, [dm('m1')])).rejects.toMatchObject({
      code: 'invalid_message',
    })
    expect(await e.rows('messages')).toHaveLength(0)
  })

  it('names are honoured when two channels are carried: one call, one email and one whatsapp message, each on its own channel', async () => {
    const c = await connectDm()
    const host = hostFor(['email', 'whatsapp'])
    const batch = () => [dm('w1', { channel: 'whatsapp' }), mail('e1', { channel: 'email' })]
    expect(await host.capture(c.id, batch())).toEqual({ captured: 2, existing: 0, skipped: 0 })
    for (const table of ['messages', 'threads', 'interactions'])
      expect((await e.rows(table)).map((r) => r.channel).sort(), table).toEqual(['email', 'whatsapp'])
    expect(await host.capture(c.id, batch())).toEqual({ captured: 0, existing: 2, skipped: 0 })
  })

  it.each([
    ['a channel the connector does not carry', ['whatsapp'], 'email'],
    ['a channel the connector does not carry (form)', ['whatsapp'], 'form'],
    ['calendar', ['whatsapp', 'calendar'], 'calendar'],
    ['an unknown channel', ['whatsapp'], 'telegram'],
  ])('refuses %s as invalid_message and writes nothing', async (_name, carried, channel) => {
    const c = await connectDm()
    await expect(hostFor(carried).capture(c.id, [dm('m1', { channel })])).rejects.toMatchObject({
      code: 'invalid_message',
    })
    expect(await e.rows('messages')).toHaveLength(0)
    expect(await e.rows('threads')).toHaveLength(0)
  })

  // The kit's fake host runs this identical table (`packages/connector/src/fake-host.test.ts`): the two hosts refuse the same messages with the same code (1101.29).
  const table: Array<[string, readonly string[] | undefined, string | undefined, string]> = [
    ['one message channel, none named', ['whatsapp'], undefined, 'ok'],
    ['one message channel plus calendar, none named', ['whatsapp', 'calendar'], undefined, 'ok'],
    ['two message channels, none named', ['email', 'whatsapp'], undefined, 'invalid_message'],
    ['two message channels, one named', ['email', 'whatsapp'], 'whatsapp', 'ok'],
    ['a channel the connector does not carry', ['whatsapp'], 'email', 'invalid_message'],
    ['calendar', ['whatsapp', 'calendar'], 'calendar', 'invalid_message'],
    ['form', ['whatsapp'], 'form', 'invalid_message'],
    ['an unknown channel', ['whatsapp'], 'telegram', 'invalid_message'],
    ['no channels declared: email by default', undefined, undefined, 'ok'],
    ['no channels declared: whatsapp named', undefined, 'whatsapp', 'invalid_message'],
  ]
  it.each(table)('the host and the fake host agree: %s', async (_name, channels, named, expected) => {
    const c = await connectDm()
    const host = createConnectorHost(deps(), {
      id: DM_ID,
      provider: { id: DM_PROVIDER },
      ...(channels ? { channels } : {}),
    })
    const outcome = await host.capture(c.id, [dm('a', named ? { channel: named } : {})]).then(
      () => 'ok',
      (err: { code?: string }) => err.code ?? 'error',
    )
    expect(outcome).toBe(expected)
  })

  it('email capture answers as before: no channel named, an email-only connector', async () => {
    const c = await seedMailConnection()
    const res = await hostFor(['email'], 'mailer').capture(c.id as string, [mail('a1')])
    expect(res).toEqual({ captured: 1, existing: 0, skipped: 0 })
    expect((await e.rows('messages')).map((r) => r.channel)).toEqual(['email'])
  })

  it('a connector that declares no channels is an email connector', async () => {
    const c = await seedMailConnection()
    const res = await hostFor(undefined, 'mailer').capture(c.id as string, [mail('a1')])
    expect(res.captured).toBe(1)
  })
})

describe('CHN213 group 5: the pipeline takes the channel from the port (#142, D4)', () => {
  it('a whatsapp capture writes whatsapp on its thread, message and interaction, with the events an email capture emits', async () => {
    const c = await connectDm()
    await hostFor().capture(c.id, [dm('m1')])
    expect((await e.rows('threads')).map((r) => r.channel)).toEqual(['whatsapp'])
    expect((await e.rows('messages')).map((r) => r.channel)).toEqual(['whatsapp'])
    expect((await e.rows('interactions')).map((r) => r.channel)).toEqual(['whatsapp'])
    const dmTypes = (await eventTypes()).filter((t) => !t.startsWith('connection.') && !t.startsWith('identity.'))

    await e.reset()
    const m = await seedMailConnection()
    await hostFor(['email'], 'mailer').capture(m.id as string, [mail('a1')])
    const mailTypes = (await eventTypes()).filter((t) => !t.startsWith('connection.') && !t.startsWith('identity.'))
    expect(dmTypes.sort()).toEqual(mailTypes.sort())
    expect(dmTypes).toEqual(expect.arrayContaining(['thread.created', 'message.created', 'interaction.created']))
  })

  it('captures the same external id again through another connection as existing: no second row, no second event', async () => {
    const first = await connectDm(OWN)
    const second = await connectDm('+14155550101')
    await hostFor().capture(first.id, [dm('m1')])
    const events = (await e.rows('events')).length
    const res = await hostFor().capture(second.id, [dm('other-provider-id', { external_id: 'wamid.m1' })])
    expect(res).toMatchObject({ captured: 0, existing: 1 })
    expect(await e.rows('messages')).toHaveLength(1)
    expect((await e.rows('events')).length).toBe(events)
  })

  it('an email message with the same external id is not taken as existing for a whatsapp capture, nor the reverse', async () => {
    const mailConn = await seedMailConnection()
    const dmConn = await connectDm()
    await hostFor(['email'], 'mailer').capture(mailConn.id as string, [mail('a1', { external_id: 'shared-x' })])
    const forward = await hostFor().capture(dmConn.id, [dm('b1', { external_id: 'shared-x' })])
    expect(forward).toEqual({ captured: 1, existing: 0, skipped: 0 })
    expect((await e.rows('messages')).map((r) => r.channel).sort()).toEqual(['email', 'whatsapp'])
    // the stored bodies are the two different messages'
    const prefixes = await objects.list('')
    expect(prefixes.filter((k) => k.includes('/messages/whatsapp/')).length).toBeGreaterThan(0)
    expect(prefixes.filter((k) => k.includes('/messages/email/')).length).toBeGreaterThan(0)

    await e.reset()
    const dmConn2 = await connectDm()
    const mailConn2 = await seedMailConnection('own2@mail.test')
    await hostFor().capture(dmConn2.id, [dm('b1', { external_id: 'shared-y' })])
    const back = await hostFor(['email'], 'mailer').capture(mailConn2.id as string, [
      mail('a1', { external_id: 'shared-y' }),
    ])
    expect(back).toEqual({ captured: 1, existing: 0, skipped: 0 })
    expect((await e.rows('messages')).map((r) => r.channel).sort()).toEqual(['email', 'whatsapp'])
  })
})

describe('CHN213 group 8: the connector-declared contact policy (D6)', () => {
  it('a DM connection is created with the connector’s declared none', async () => {
    const c = await connectDm()
    expect(c.contact_creation).toBe('none')
  })

  it('an unknown number, inbound and outbound, creates no contact and no contact.created, and stays an unattached phone identity', async () => {
    const c = await connectDm()
    expect(await e.rows('contacts')).toHaveLength(0) // empty state
    const res = await hostFor().capture(c.id, [
      dm('in1'),
      dm('out1', {
        sent_by_connection: true,
        participants: [
          { kind: 'phone', value: OWN, role: 'from' },
          { kind: 'phone', value: '+14155550177', role: 'to' },
        ],
      }),
    ])
    expect(res.captured).toBe(2)
    expect(await e.rows('contacts')).toHaveLength(0)
    expect(await eventTypes()).not.toContain('contact.created')
    expect(await e.rows('messages')).toHaveLength(2)
    expect(await e.rows('interactions')).toHaveLength(2)
    const ids = await e.rows('identities')
    const phones = ids.filter((r) => r.kind === 'phone' && r.value !== OWN)
    expect(phones.map((r) => r.value).sort()).toEqual([THEM, '+14155550177'].sort())
    expect(phones.every((r) => r.contact_id === null)).toBe(true)
    expect(phones.every((r) => r.own === false)).toBe(true)
    expect(ids.filter((r) => r.kind === 'phone' && r.own === true).map((r) => r.value)).toEqual([OWN])
    const participants = await e.rows('interaction_participants')
    expect(participants.map((p) => p.identity_id)).toEqual(expect.arrayContaining(phones.map((p) => p.id)))
  })

  it('a number already on a contact links the message to that contact', async () => {
    const c = await connectDm()
    const contact = await e.insert('contacts', { name: 'Dana' })
    const known = await e.insert('identities', { kind: 'phone', value: THEM, contact_id: contact.id, own: false })
    await hostFor().capture(c.id, [dm('in1')])
    expect(await e.rows('contacts')).toHaveLength(1)
    const participants = await e.rows('interaction_participants')
    expect(participants.map((p) => p.identity_id)).toContain(known.id)
  })

  it('after connections.update to sent_and_received, the next capture creates the contact', async () => {
    const c = await connectDm()
    await hostFor().capture(c.id, [dm('in1')])
    expect(await e.rows('contacts')).toHaveLength(0)
    const upd = await api('PATCH', `/meta/v1/connections/${c.id}`, { contact_creation: 'sent_and_received' })
    expect(upd.status).toBe(200)
    await hostFor().capture(c.id, [dm('in2', { provider_thread_id: 'conv-2', external_id: 'wamid.in2' })])
    expect(await e.rows('contacts')).toHaveLength(1)
    expect(await eventTypes()).toContain('contact.created')
  })
})
