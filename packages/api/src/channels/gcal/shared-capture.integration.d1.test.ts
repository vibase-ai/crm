import type { CapturedCalendarEvent } from '@vibase/connector'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { createConnectorHost } from '../../connectors/host.js'
import { memoryObjectStore } from '../../objects/store.js'
import { openD1Engine, type Engine } from '../../test/engines.js'
import { SEED_AT } from '../../test/insert.js'
import { nodeStreams } from '../../test/streams.js'
import { captureCalendarPage } from './capture.js'
import { LEAD, OWNER } from './test/events.js'
import type { GoogleEvent } from './types.js'

// [[CHN1101]] group 1 (D1, D4): one capture, two callers. A Google page and a `host.captureEvents` call carrying the same meeting leave the same rows, the same people with the same contacts and the same events; then the
// same cancellation through each does too. Each caller runs in a world of its own (the second event of two connections would fold by iCalUID, [[CORE980]] D9).
const NOW = new Date('2026-12-11T10:00:00.000Z')
const UID = 'shared-meeting@example.test'

const google: GoogleEvent = {
  id: 'meeting-1',
  status: 'confirmed',
  created: '2026-12-11T09:02:11.000Z',
  summary: 'Intro call',
  location: 'Room 4',
  iCalUID: UID,
  organizer: { email: OWNER, displayName: 'Olive Owner' },
  start: { dateTime: '2026-12-15T11:00:00+01:00' },
  end: { dateTime: '2026-12-15T11:30:00+01:00' },
  attendees: [
    { email: OWNER, displayName: 'Olive Owner', organizer: true, responseStatus: 'accepted' },
    { email: LEAD, displayName: 'Lee Lead', responseStatus: 'tentative' },
  ],
}
const neutral: CapturedCalendarEvent = {
  external_id: 'meeting-1',
  ical_uid: UID,
  status: 'confirmed',
  start_at: '2026-12-15T10:00:00.000Z',
  end_at: '2026-12-15T10:30:00.000Z',
  title: 'Intro call',
  location: 'Room 4',
  booked_at: '2026-12-11T09:02:11.000Z',
  attendees: [
    { address: OWNER, name: 'Olive Owner', role: 'organizer', response: 'accepted' },
    { address: LEAD, name: 'Lee Lead', role: 'attendee', response: 'tentative' },
  ],
}

let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
afterEach(async () => {
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

let currentConnection = ''
async function seedWorld(kind: 'google' | 'sandbox'): Promise<string> {
  await e.reset()
  if (kind === 'sandbox')
    await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('sandbox')").run()
  const own = await e.insert('identities', { kind: 'email', value: OWNER, contact_id: null, own: true })
  const contact = await e.insert('contacts', { name: 'Lee Lead' })
  await e.insert('identities', { kind: 'email', value: LEAD, contact_id: contact.id, own: false })
  const row = await e.insert('connections', {
    provider: kind === 'google' ? 'google' : 'sandbox',
    ...(kind === 'sandbox' ? { connector: 'sandbox', capabilities: ['capture'] } : {}),
    account_id: 'acct-1',
    identity_id: own.id,
    owner_id: e.user2Id,
    status: 'active',
    granted_scopes: [],
    connected_at: SEED_AT,
  })
  currentConnection = row.id as string
  return currentConnection
}

const deps = () => ({
  binding: e.binding,
  organizationId: e.organizationId,
  clock: () => NOW,
  newId: () => uuidv7(NOW),
  randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
})
const hostFor = () =>
  createConnectorHost(
    {
      ...deps(),
      objects: memoryObjectStore(),
      streams: nodeStreams(),
      ports: { settings: async () => ({}), credential: async () => null, storeCredential: async () => undefined },
    },
    { id: 'sandbox', provider: { id: 'sandbox' }, channels: ['email', 'calendar'] },
  )

const GOOGLE = { run: (id: string, events: GoogleEvent[]) => captureCalendarPage(deps(), id, events) }
const HOST = { run: (id: string, events: CapturedCalendarEvent[]) => hostFor().captureEvents(id, events) }

/** Everything the capture left, with ids and the connection's own stamps taken out, so two worlds compare. */
async function snapshot() {
  const identities = (await e.rows('identities')) as Record<string, any>[]
  const byId = new Map(identities.map((i) => [i.id as string, i.value as string]))
  const events = (await e.rows('calendar_events')) as Record<string, any>[]
  const emitted = (await e.events()) as Record<string, any>[]
  const out = {
    events: events.map(({ id: _id, created_at: _c, updated_at: _u, ...rest }) => rest),
    attendees: ((await e.rows('calendar_event_attendees')) as Record<string, any>[])
      .map((a) => [byId.get(a.identity_id), a.role, a.response, a.name, a.created_by])
      .sort(),
    contacts: ((await e.rows('contacts')) as Record<string, any>[]).map((c) => c.name),
    identityValues: identities.map((i) => [i.value, i.contact_id === null]).sort(),
    emitted: emitted.map((x) => ({
      type: x.type,
      actor_id: x.actor_id,
      before: strip(x.before),
      after: strip(x.after),
    })),
  }
  // The two worlds have owners and connections of their own: those ids are the values that must differ.
  return JSON.parse(
    JSON.stringify(out).replaceAll(e.user2Id, 'OWNER').replaceAll(currentConnection, 'CONN'),
  ) as typeof out
}
const strip = (record: unknown): unknown => {
  if (record === null || record === undefined) return record
  const { id: _id, created_at: _c, updated_at: _u, attendees, ...rest } = record as Record<string, any>
  return {
    ...rest,
    attendees: (attendees ?? []).map((a: Record<string, any>) => [a.role, a.response, a.name]).sort(),
  }
}

describe('one capture, two callers (D1)', () => {
  it('a Google page and a host call carrying the same meeting leave the same event, people and event', async () => {
    const g = await seedWorld('google')
    expect(await GOOGLE.run(g, [google])).toMatchObject({ outcome: 'page', taken: 1, failed: 0 })
    const viaGoogle = await snapshot()

    const s = await seedWorld('sandbox')
    expect(await HOST.run(s, [neutral])).toEqual({ created: 1, updated: 0, unchanged: 0, skipped: {}, failed: 0 })
    const viaHost = await snapshot()

    expect(viaHost.events).toHaveLength(1)
    expect(viaHost.emitted.map((x) => x.type)).toEqual(['calendar_event.created'])
    expect(viaHost.contacts).toEqual(['Lee Lead'])
    expect(viaHost.events[0]).toMatchObject({ created_by: 'OWNER', status: 'confirmed', title: 'Intro call' })
    expect(viaHost.events).toEqual(viaGoogle.events)
    expect(viaHost.attendees).toEqual(viaGoogle.attendees)
    expect(viaHost.contacts).toEqual(viaGoogle.contacts)
    expect(viaHost.identityValues).toEqual(viaGoogle.identityValues)
    expect(viaHost.emitted).toEqual(viaGoogle.emitted)
  })

  it('the same cancellation through each leaves the same updated event and keeps the row', async () => {
    const g = await seedWorld('google')
    await GOOGLE.run(g, [google])
    expect(await GOOGLE.run(g, [{ id: google.id, status: 'cancelled' }])).toMatchObject({ updated: 1 })
    const viaGoogle = await snapshot()

    const s = await seedWorld('sandbox')
    await HOST.run(s, [neutral])
    expect(await HOST.run(s, [{ external_id: neutral.external_id, status: 'cancelled', attendees: [] }])).toEqual({
      created: 0,
      updated: 1,
      unchanged: 0,
      skipped: {},
      failed: 0,
    })
    const viaHost = await snapshot()

    expect(viaHost.events).toHaveLength(1)
    expect(viaHost.events[0]).toMatchObject({ status: 'cancelled', title: 'Intro call' })
    expect(viaHost.emitted.map((x) => x.type)).toEqual(['calendar_event.created', 'calendar_event.updated'])
    expect(viaHost.events).toEqual(viaGoogle.events)
    expect(viaHost.attendees).toEqual(viaGoogle.attendees)
    expect(viaHost.emitted).toEqual(viaGoogle.emitted)
  })
})
