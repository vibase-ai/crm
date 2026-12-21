import { createFakeHost, type CapturedCalendarEvent } from '@vibase/connector'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { memoryObjectStore } from '../objects/store.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { nodeStreams } from '../test/streams.js'
import { ConnectorHostError, createConnectorHost } from './host.js'

// [[CHN1101]] groups 3 and 4 (D4): `host.captureEvents` on a local D1 binding with the real shared capture, and its refusals, each beside the kit's fake host answering the same code for the same input.
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('sandbox'), ('other')").run()
})
afterEach(async () => {
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

const NOW = new Date('2026-12-11T10:00:00.000Z')
const OWNER = 'own@sandbox.test'
const LEAD = 'lead@prospect.test'
const BOTH = ['email', 'calendar']
const hostFor = (id = 'sandbox', channels: readonly string[] | null = BOTH) =>
  createConnectorHost(
    {
      binding: e.binding,
      organizationId: e.organizationId,
      objects: memoryObjectStore(),
      streams: nodeStreams(),
      clock: () => NOW,
      newId: () => uuidv7(NOW),
      randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
      ports: { settings: async () => ({}), credential: async () => null, storeCredential: async () => undefined },
    },
    { id, provider: { id }, ...(channels === null ? {} : { channels }) },
  )

let seq = 0
async function connection(over: Record<string, unknown> = {}) {
  const own = await e.insert('identities', { kind: 'email', value: OWNER, contact_id: null, own: true })
  return e.insert('connections', {
    provider: 'sandbox',
    connector: 'sandbox',
    capabilities: ['capture'],
    account_id: `acct-${seq++}`,
    identity_id: own.id,
    owner_id: e.user2Id,
    status: 'active',
    granted_scopes: [],
    connected_at: '2026-10-22T08:00:00.000Z',
    ...over,
  })
}
async function lead() {
  const contact = await e.insert('contacts', { name: 'Lee Lead' })
  await e.insert('identities', { kind: 'email', value: LEAD, contact_id: contact.id, own: false })
}

const event = (over: Partial<CapturedCalendarEvent> = {}): CapturedCalendarEvent => ({
  external_id: 'sandbox-1',
  ical_uid: 'sandbox-1@sandbox.invalid',
  status: 'confirmed',
  start_at: '2026-12-15T10:00:00.000Z',
  end_at: '2026-12-15T10:30:00.000Z',
  title: 'Intro call',
  attendees: [
    { address: OWNER, role: 'organizer', response: 'accepted' },
    { address: LEAD, name: 'Lee Lead', role: 'attendee', response: 'needs_action' },
  ],
  ...over,
})
const TABLES = [
  'calendar_events',
  'calendar_event_sources',
  'calendar_event_attendees',
  'identities',
  'contacts',
  'events',
] as const
const written = async () =>
  Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await e.rows(t)).length])))
const emittedTypes = async () => (await e.events()).map((x) => x.type)
const result = (over: Record<string, unknown> = {}) => ({
  created: 0,
  updated: 0,
  unchanged: 0,
  skipped: {},
  failed: 0,
  ...over,
})

describe('group 3: through the host the shared rules hold (D4)', () => {
  it('creates the event as the connection’s owner, not the connector, and emits calendar_event.created once', async () => {
    const c = await connection()
    await lead()
    expect(await hostFor().captureEvents(c.id as string, [event()])).toEqual(result({ created: 1 }))
    expect(await e.rows('calendar_events')).toEqual([
      expect.objectContaining({ title: 'Intro call', status: 'confirmed', created_by: e.user2Id }),
    ])
    expect(await emittedTypes()).toEqual(['calendar_event.created'])
    for (const x of await e.events()) expect(x.actor_id).toBe(e.user2Id)
  })

  const REFUSED: [string, Partial<CapturedCalendarEvent>, string][] = [
    ['private', { private: true }, 'private'],
    [
      'internal_only',
      { attendees: [{ address: 'sam@sandbox.test', role: 'organizer', response: 'accepted' }] },
      'internal_only',
    ],
    [
      'no_contact',
      { attendees: [{ address: 'new@prospect.test', role: 'organizer', response: 'accepted' }] },
      'no_contact',
    ],
  ]
  for (const [rule, over, reason] of REFUSED)
    it(`a new event refused by the ${rule} rule is counted under ${reason} and writes nothing`, async () => {
      const c = await connection()
      await lead()
      const before = await written()
      expect(await hostFor().captureEvents(c.id as string, [event(over)])).toEqual(result({ skipped: { [reason]: 1 } }))
      expect(await written()).toEqual(before)
    })

  it('the setting that would admit it admits it', async () => {
    const c = await connection({ capture_private_events: true })
    await lead()
    expect(await hostFor().captureEvents(c.id as string, [event({ private: true })])).toEqual(result({ created: 1 }))
  })

  it('a cancelled event with no source is skipped cancelled_unknown and writes nothing', async () => {
    const c = await connection()
    await lead()
    const before = await written()
    expect(
      await hostFor().captureEvents(c.id as string, [{ external_id: 'zzz', status: 'cancelled', attendees: [] }]),
    ).toEqual(result({ skipped: { cancelled_unknown: 1 } }))
    expect(await written()).toEqual(before)
  })

  it('a cancellation of a known event is synced from the stored event with status cancelled, the row kept', async () => {
    const c = await connection()
    await lead()
    await hostFor().captureEvents(c.id as string, [event()])
    expect(
      await hostFor().captureEvents(c.id as string, [{ external_id: 'sandbox-1', status: 'cancelled', attendees: [] }]),
    ).toEqual(result({ updated: 1 }))
    expect(await e.rows('calendar_events')).toEqual([
      expect.objectContaining({ status: 'cancelled', title: 'Intro call', start_at: '2026-12-15T10:00:00.000Z' }),
    ])
    expect((await e.rows('calendar_event_attendees')).length).toBe(2)
    expect(await emittedTypes()).toEqual(['calendar_event.created', 'calendar_event.updated'])
  })

  it('a repeat is unchanged and emits nothing', async () => {
    const c = await connection()
    await lead()
    await hostFor().captureEvents(c.id as string, [event()])
    const before = await written()
    expect(await hostFor().captureEvents(c.id as string, [event()])).toEqual(result({ unchanged: 1 }))
    expect(await written()).toEqual(before)
  })

  it('a change to a captured event is applied whatever the settings say', async () => {
    const c = await connection()
    await lead()
    await hostFor().captureEvents(c.id as string, [event()])
    expect(await hostFor().captureEvents(c.id as string, [event({ private: true, title: 'Moved' })])).toEqual(
      result({ updated: 1 }),
    )
    expect((await e.rows('calendar_events'))[0]).toMatchObject({ title: 'Moved' })
  })

  it('never creates a contact: a new address becomes an identity with none, even with the contact rule off', async () => {
    const c = await connection({ capture_events_without_contact: true })
    await lead()
    const contacts = (await e.rows('contacts')).length
    expect(
      await hostFor().captureEvents(c.id as string, [
        event({
          attendees: [
            { address: OWNER, role: 'organizer', response: 'accepted' },
            { address: 'new@prospect.test', role: 'attendee', response: 'needs_action' },
          ],
        }),
      ]),
    ).toEqual(result({ created: 1 }))
    expect((await e.rows('contacts')).length).toBe(contacts)
    const fresh = (await e.rows('identities')).find((i) => i.value === 'new@prospect.test')
    expect(fresh).toMatchObject({ contact_id: null })
  })

  it('an event the bounds skip is counted under its reason', async () => {
    const c = await connection()
    await lead()
    const crowd = Array.from({ length: 201 }, (_, i) => ({
      address: `p${i}@prospect.test`,
      role: 'attendee' as const,
      response: 'accepted' as const,
    }))
    expect(
      await hostFor().captureEvents(c.id as string, [
        event({ external_id: 'x'.repeat(1025) }),
        event({ external_id: 'crowd', attendees: crowd }),
      ]),
    ).toEqual(result({ skipped: { id_too_long: 1, too_many_participants: 1 } }))
  })
})

describe('group 4: the refusals (D4), each with no row and no event; the fake host answers the same code', () => {
  type World = { conn: 'ok' | 'unknown' | 'other' | 'reauth' | 'send_only'; channels?: readonly string[] }
  const CASES: [code: string, world: World, input: () => unknown, inFake: boolean][] = [
    ['connection_not_found', { conn: 'unknown' }, () => [event()], true],
    ['connection_not_owned', { conn: 'other' }, () => [event()], false],
    ['connection_not_active', { conn: 'reauth' }, () => [event()], true],
    ['capability_missing', { conn: 'send_only' }, () => [event()], true],
    ['channel_missing', { conn: 'ok', channels: ['email'] }, () => [event()], true],
    [
      'too_many_messages',
      { conn: 'ok' },
      () => Array.from({ length: 26 }, (_, i) => event({ external_id: `e${i}` })),
      true,
    ],
    ['invalid_message', { conn: 'ok' }, () => [{ external_id: '', status: 'maybe' }], true],
    ['invalid_message', { conn: 'ok' }, () => 'not a list', true],
    ['invalid_message', { conn: 'ok' }, () => [event({ start_at: '2026-12-15' })], true],
    [
      'invalid_message',
      { conn: 'ok' },
      () => [event({ attendees: [{ address: OWNER, role: 'organizer', response: 'accepted', extra: 1 } as never] })],
      true,
    ],
    ['invalid_message', { conn: 'ok' }, () => [{ ...event(), surprise: 1 }], true],
  ]
  for (const [code, world, input] of CASES)
    it(`${code}${typeof input() === 'string' ? ' (not a list)' : ''}: the real host refuses with no write and no event`, async () => {
      const row = await connection({
        ...(world.conn === 'other' ? { connector: 'other', provider: 'other' } : {}),
        ...(world.conn === 'reauth' ? { status: 'reauth_required' } : {}),
        ...(world.conn === 'send_only' ? { capabilities: ['send'] } : {}),
      })
      await lead()
      const id = world.conn === 'unknown' ? uuidv7(NOW) : (row.id as string)
      const before = await written()
      await expect(
        hostFor('sandbox', world.channels ?? BOTH).captureEvents(id, input() as never),
      ).rejects.toMatchObject({
        name: ConnectorHostError.name,
        code,
      })
      expect(await written()).toEqual(before)
    })

  for (const [code, world, input, inFake] of CASES)
    if (inFake)
      it(`${code}${typeof input() === 'string' ? ' (not a list)' : ''}: the fake host refuses with the same code`, async () => {
        const host = createFakeHost({
          connections: [
            {
              id: 'c1',
              capabilities: world.conn === 'send_only' ? ['send'] : ['capture'],
              status: world.conn === 'reauth' ? 'reauth_required' : 'active',
            },
          ],
          channels: (world.channels ?? BOTH) as never,
        })
        await expect(
          host.captureEvents(world.conn === 'unknown' ? 'nope' : 'c1', input() as never),
        ).rejects.toMatchObject({
          code,
        })
        expect(host.recorded.eventCaptures).toEqual([])
      })

  it('a host with no channels listed refuses as a connector without calendar', async () => {
    const c = await connection()
    await expect(hostFor('sandbox', null).captureEvents(c.id as string, [event()])).rejects.toMatchObject({
      code: 'channel_missing',
    })
  })

  it('25 events pass the bound', async () => {
    const c = await connection()
    await lead()
    const events = Array.from({ length: 25 }, (_, i) => event({ external_id: `e${i}`, ical_uid: `e${i}@x.invalid` }))
    expect(await hostFor().captureEvents(c.id as string, events)).toEqual(result({ created: 25 }))
  })
})
