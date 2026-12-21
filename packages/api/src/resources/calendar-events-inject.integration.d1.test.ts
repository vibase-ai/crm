import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import sandbox from '@vibase/connector-sandbox'
import { isAgentGrantable } from '../auth/roles.js'
import { openConnectorKit, type ConnectorKit } from '../test/connector-kit.js'
import type { Actor } from '../test/action-kit.js'
import { createVibaseRegistry } from '../operations.js'

// [[CHN1102]] groups 1 to 4 and 7 ([[CHN1101]] D8 to D11): `calendar_events.inject` through the real host, with the sandbox installed. Every refusal leaves no row, no identity and no event, and the connector is not
// called where the refusal precedes it.
let k: ConnectorKit
let agent: Actor
const INJECT = '/api/v1/calendar-events/inject'
const OWN = 'own@sandbox.test'
const LEAD = 'lead@example.test'
let connectorCalls = 0
// The sandbox, counting the calls that reach its handler.
const counting = defineConnector({
  ...sandbox,
  injectCalendarEvent: async (input, host) => {
    connectorCalls++
    return sandbox.injectCalendarEvent!(input, host)
  },
})
const bare = defineConnector({
  id: 'bare',
  provider: defineProvider({ id: 'bare' }),
  channels: ['email', 'calendar'],
  capabilities: ['capture', 'send'],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
})
const boom = defineConnector({
  id: 'boom',
  provider: defineProvider({ id: 'boom' }),
  channels: ['email', 'calendar'],
  capabilities: ['capture'],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
  injectCalendarEvent: async (input) => {
    throw new Error(`failed for ${input.title} ${JSON.stringify(input.attendees)}`)
  },
})
const connectors = [counting, bare, boom]

beforeAll(async () => {
  k = await openConnectorKit({ connectors })
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  await k.d1.prepare("delete from connection_providers where provider <> 'google'").run()
  agent = await k.actor('injector', 'agent', ['calendar_events:write', 'calendar_events:read'])
  connectorCalls = 0
})
afterEach(() => vi.restoreAllMocks())

const contact = async (address: string): Promise<string> => {
  const made = await k.call(k.owner, 'POST', '/api/v1/contacts', { name: address })
  expect(made.status).toBe(201)
  await k.d1
    .prepare(
      "insert into identities (id, kind, value, own, contact_id, created_by, created_at, updated_at) values (?, 'email', ?, 0, ?, ?, ?, ?)",
    )
    .bind(crypto.randomUUID(), address, made.body.id, k.owner.id, k.now().toISOString(), k.now().toISOString())
    .run()
  return made.body.id as string
}
const meeting = (connection: string, over: Record<string, unknown> = {}) => ({
  connection_id: connection,
  title: 'Intro call',
  start_at: '2026-12-15T10:00:00Z',
  end_at: '2026-12-15T10:30:00Z',
  attendees: [{ address: LEAD }],
  ...over,
})
const inject = (body: unknown, actor = agent) => k.call(actor, 'POST', INJECT, body)
const TABLES = [
  'calendar_events',
  'calendar_event_attendees',
  'calendar_event_sources',
  'identities',
  'contacts',
  'events',
] as const
const snapshot = async () =>
  Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await k.rows(t)).length])))
const eventsOf = async (type: string) => (await k.events(type)).length
const created = async (connection: string, over: Record<string, unknown> = {}) => {
  const out = await inject(meeting(connection, over))
  expect(out.status, JSON.stringify(out.body)).toBe(201)
  return out.body as { calendar_event_id: string; outcome: string }
}

describe('group 1: the scope and the registry', () => {
  it('calendar_events:write is member and agent-grantable and gates only calendar_events.inject', () => {
    const registry = createVibaseRegistry()
    expect(registry.declaredScopes()).toContain('calendar_events:write')
    expect(isAgentGrantable('calendar_events:write')).toBe(true)
    const users = registry
      .operations()
      .filter((o) => 'scope' in o && o.scope?.resource === 'calendar_events' && o.scope.action === 'write')
      .map((o) => o.name)
    expect(users).toEqual(['calendar_events.inject'])
  })
  it('an agent without calendar_events:write is refused 403 naming it, and read alone cannot inject', async () => {
    const connection = await k.connect(counting, OWN)
    await contact(LEAD)
    for (const scopes of [['calendar_events:read'], ['messages:write']]) {
      const out = await inject(meeting(connection), k.as(agent, scopes))
      expect([out.status, out.body.error.code]).toEqual([403, 'insufficient_scope'])
      expect(out.body.error.message).toContain('calendar_events:write')
    }
    expect(connectorCalls).toBe(0)
    expect((await k.rows('calendar_events')).length).toBe(0)
  })
  it('the operation is present with no connector installed and answers 409 inject_unsupported there', async () => {
    const empty = await openConnectorKit({ connectors: [] })
    try {
      await empty.reset()
      const out = await empty.call(empty.owner, 'POST', INJECT, meeting(crypto.randomUUID(), { attendees: undefined }))
      // No connection at all: not_found; the registry holds the operation, which is what a tool list needs.
      expect(out.status).toBe(404)
      expect(empty.registry.operations().some((o) => o.name === 'calendar_events.inject')).toBe(true)
      const identity = crypto.randomUUID()
      const at = empty.now().toISOString()
      await empty.d1
        .prepare(
          "insert into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'email', 'g@example.test', 1, ?, ?, ?)",
        )
        .bind(identity, empty.owner.id, at, at)
        .run()
      const google = crypto.randomUUID()
      await empty.d1
        .prepare(
          "insert into connections (id, created_at, updated_at, created_by, provider, account_id, identity_id, owner_id, status, granted_scopes, connected_at) values (?, ?, ?, ?, 'google', 'g-sub', ?, ?, 'active', '[]', ?)",
        )
        .bind(google, at, at, empty.owner.id, identity, empty.owner.id, at)
        .run()
      const refused = await empty.call(empty.owner, 'POST', INJECT, meeting(google))
      expect([refused.status, refused.body.error.code]).toEqual([409, 'inject_unsupported'])
    } finally {
      await empty.close()
    }
  })
})

describe('group 2: refusals leave nothing behind', () => {
  const REFUSALS: Array<{
    name: string
    setup: () => Promise<{ body: Record<string, unknown>; before?: () => Promise<void> }>
    status: number
    code: string
    precedes: boolean
  }> = [
    {
      name: 'an unknown connection',
      setup: async () => ({ body: meeting(crypto.randomUUID()) }),
      status: 404,
      code: 'not_found',
      precedes: true,
    },
    {
      name: 'an unknown calendar_event_id',
      setup: async () => ({
        body: { connection_id: await k.connect(counting, OWN), calendar_event_id: crypto.randomUUID(), title: 'x' },
      }),
      status: 404,
      code: 'not_found',
      precedes: true,
    },
    {
      name: 'an event that exists but has no source from this connection',
      setup: async () => {
        await contact(LEAD)
        const other = await k.connect(counting, 'other@sandbox.test')
        const made = await created(other)
        const connection = await k.connect(counting, OWN)
        connectorCalls = 0
        return { body: { connection_id: connection, calendar_event_id: made.calendar_event_id, title: 'x' } }
      },
      status: 404,
      code: 'not_found',
      precedes: true,
    },
    {
      name: 'a deleted connection',
      setup: async () => {
        const connection = await k.connect(counting, OWN)
        await k.d1
          .prepare('update connections set deleted_at = ? where id = ?')
          .bind(k.now().toISOString(), connection)
          .run()
        return { body: meeting(connection) }
      },
      status: 409,
      code: 'inject_unsupported',
      precedes: true,
    },
    {
      name: 'a connection that needs a reconnect',
      setup: async () => {
        const connection = await k.connect(counting, OWN)
        await k.d1.prepare("update connections set status = 'reauth_required' where id = ?").bind(connection).run()
        return { body: meeting(connection) }
      },
      status: 409,
      code: 'inject_unsupported',
      precedes: true,
    },
    {
      name: 'a google connection',
      setup: async () => {
        const at = k.now().toISOString()
        const identity = crypto.randomUUID()
        await k.d1
          .prepare(
            "insert into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'email', 'g@example.test', 1, ?, ?, ?)",
          )
          .bind(identity, k.owner.id, at, at)
          .run()
        const id = crypto.randomUUID()
        await k.d1
          .prepare(
            "insert into connections (id, created_at, updated_at, created_by, provider, account_id, identity_id, owner_id, status, granted_scopes, connected_at) values (?, ?, ?, ?, 'google', 'g-sub', ?, ?, 'active', '[]', ?)",
          )
          .bind(id, at, at, k.owner.id, identity, k.owner.id, at)
          .run()
        return { body: meeting(id) }
      },
      status: 409,
      code: 'inject_unsupported',
      precedes: true,
    },
    {
      name: 'a connector that is no longer installed',
      setup: async () => {
        const connection = await k.connect(counting, OWN)
        await k.d1.prepare("update connections set connector = 'gone' where id = ?").bind(connection).run()
        return { body: meeting(connection) }
      },
      status: 409,
      code: 'inject_unsupported',
      precedes: true,
    },
    {
      name: 'a connector without injectCalendarEvent',
      setup: async () => ({ body: meeting(await k.connect(bare, 'own@bare.test')) }),
      status: 409,
      code: 'inject_unsupported',
      precedes: true,
    },
    {
      name: 'a connection without capture',
      setup: async () => ({ body: meeting(await k.connect(counting, OWN, ['send'])) }),
      status: 409,
      code: 'inject_unsupported',
      precedes: true,
    },
    {
      name: 'mixed date and date-time',
      setup: async () => ({
        body: meeting(await k.connect(counting, OWN), { start_at: '2026-12-15', end_at: '2026-12-16T10:00:00Z' }),
      }),
      status: 400,
      code: 'validation_error',
      precedes: true,
    },
    {
      name: 'a new meeting with no end_at',
      setup: async () => ({ body: meeting(await k.connect(counting, OWN), { end_at: undefined }) }),
      status: 400,
      code: 'validation_error',
      precedes: true,
    },
    {
      name: 'a new meeting that is cancelled',
      setup: async () => ({ body: meeting(await k.connect(counting, OWN), { status: 'cancelled' }) }),
      status: 400,
      code: 'validation_error',
      precedes: true,
    },
    {
      name: 'a cancellation carrying another field',
      setup: async () => {
        await contact(LEAD)
        const connection = await k.connect(counting, OWN)
        const made = await created(connection)
        connectorCalls = 0
        return {
          body: {
            connection_id: connection,
            calendar_event_id: made.calendar_event_id,
            status: 'cancelled',
            title: 'x',
          },
        }
      },
      status: 400,
      code: 'validation_error',
      precedes: true,
    },
    {
      name: '200 attendees beside the organizer',
      setup: async () => ({
        body: meeting(await k.connect(counting, OWN), {
          attendees: Array.from({ length: 200 }, (_, i) => ({ address: `p${i}@example.test` })),
        }),
      }),
      status: 400,
      code: 'validation_error',
      precedes: true,
    },
  ]
  it.each(REFUSALS)('$name is refused with its code, no row, no event, the connector not called', async (c) => {
    const { body } = await c.setup()
    const before = await snapshot()
    connectorCalls = 0
    const out = await inject(body)
    expect([out.status, out.body?.error?.code]).toEqual([c.status, c.code])
    expect(await snapshot()).toEqual(before)
    expect(connectorCalls).toBe(0)
  })
  it('a connector that throws is 502 connector_failed, logged by connector name and without the title or an address', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const connection = await k.connect(boom, 'own@boom.test')
    const before = await snapshot()
    const out = await inject(meeting(connection, { title: 'Secret roadmap' }))
    expect([out.status, out.body.error.code]).toEqual([502, 'connector_failed'])
    expect(await snapshot()).toEqual(before)
    const lines = log.mock.calls.map((c) => c.join(' ')).join('\n')
    expect(lines).toContain('boom')
    expect(lines).not.toContain('Secret roadmap')
    expect(lines).not.toContain(LEAD)
    expect(JSON.stringify(out.body)).not.toContain('Secret roadmap')
  })
})

describe('group 3: admission answers', () => {
  const settingsOn = async (connection: string, body: Record<string, boolean>) => {
    const out = await k.call(k.owner, 'PATCH', `/meta/v1/connections/${connection}`, body)
    expect(out.status, JSON.stringify(out.body)).toBe(200)
  }
  const CASES = [
    {
      rule: 'private',
      setting: 'capture_private_events',
      settings: ['capture_private_events'],
      body: { private: true, attendees: [{ address: LEAD }] },
      known: true,
    },
    {
      rule: 'internal_only',
      setting: 'capture_internal_events',
      settings: ['capture_internal_events', 'capture_events_without_contact'],
      body: { attendees: [{ address: 'colleague@sandbox.test' }] },
      known: false,
    },
    {
      rule: 'no_contact',
      setting: 'capture_events_without_contact',
      settings: ['capture_events_without_contact'],
      body: { attendees: [{ address: 'stranger@example.test' }] },
      known: false,
    },
  ] as const
  it.each(CASES)(
    '$rule is 409 inject_not_captured naming the rule and $setting, and the setting admits it',
    async (c) => {
      await contact(LEAD)
      const connection = await k.connect(counting, OWN)
      const before = await snapshot()
      const out = await inject(meeting(connection, c.body))
      expect([out.status, out.body.error.code]).toEqual([409, 'inject_not_captured'])
      expect(out.body.error.message).toContain(c.rule)
      for (const name of c.settings) expect(out.body.error.message).toContain(name)
      expect(await snapshot()).toEqual(before)
      // Turning the settings the message names on, in one update, admits the same body.
      await settingsOn(connection, Object.fromEntries(c.settings.map((n) => [n, true])))
      const contactsBefore = (await k.rows('contacts')).length
      const taken = await inject(meeting(connection, c.body))
      expect([taken.status, taken.body.outcome]).toEqual([201, 'created'])
      // No inject ever creates a contact.
      expect((await k.rows('contacts')).length).toBe(contactsBefore)
    },
  )
  it('a change to an event the connection already has is applied whatever the settings say', async () => {
    await contact(LEAD)
    const connection = await k.connect(counting, OWN)
    const made = await created(connection)
    // Now a private meeting, on a connection that takes none new.
    const out = await inject({
      connection_id: connection,
      calendar_event_id: made.calendar_event_id,
      private: true,
      title: 'Renamed',
    })
    expect([out.status, out.body.outcome]).toEqual([201, 'updated'])
    expect((await k.rows('calendar_events', 'id = ?', made.calendar_event_id))[0]!.title).toBe('Renamed')
  })
  it('an unknown outsider becomes an identity with no contact and never a contact', async () => {
    const connection = await k.connect(counting, OWN)
    await settingsOn(connection, { capture_events_without_contact: true })
    const before = (await k.rows('contacts')).length
    await created(connection, { attendees: [{ address: 'Newcomer@Example.test' }] })
    expect((await k.rows('contacts')).length).toBe(before)
    const identity = (await k.rows('identities', 'value = ?', 'newcomer@example.test'))[0]!
    expect(identity.contact_id).toBeNull()
  })
})

describe('group 4: the lifecycle, each step counted', () => {
  it('create, all-day, move, response change, cancel, restore and a repeat', async () => {
    const contactId = await contact(LEAD)
    const connection = await k.connect(counting, OWN)
    const lead = (await k.rows('identities', 'value = ?', LEAD))[0]!
    const row = async (id: string) => (await k.rows('calendar_events', 'id = ?', id))[0]!
    const attendeesOf = async (id: string) =>
      (await k.rows('calendar_event_attendees', 'event_id = ?', id)).map((a) => ({
        identity: a.identity_id,
        role: a.role,
        response: a.response,
      }))

    // create
    const first = await created(connection)
    expect(first.outcome).toBe('created')
    expect(await eventsOf('calendar_event.created')).toBe(1)
    const stored = await row(first.calendar_event_id)
    expect(stored.status).toBe('confirmed')
    expect(stored.booked_at).toBe(k.now().toISOString())
    expect(stored.created_by).toBe(k.owner.id)
    const people = await attendeesOf(first.calendar_event_id)
    expect(people).toHaveLength(2)
    expect(people.find((p) => p.role === 'organizer')!.response).toBe('accepted')
    expect(people.find((p) => p.identity === lead.id)!.response).toBe('needs_action')
    const found = await k.call(agent, 'GET', `/api/v1/calendar-events?contact_id=${contactId}`)
    expect(found.body.data.map((e: any) => e.id)).toEqual([first.calendar_event_id])

    // all-day: exclusive end stored as the start of the day after the last
    const day = await created(connection, { start_at: '2026-12-20', end_at: '2026-12-21', title: 'Offsite' })
    const dayRow = await row(day.calendar_event_id)
    expect([Number(dayRow.all_day), dayRow.start_at, dayRow.end_at]).toEqual([
      1,
      '2026-12-20T00:00:00.000Z',
      '2026-12-21T00:00:00.000Z',
    ])
    expect(await eventsOf('calendar_event.created')).toBe(2)

    // move: one updated event with both times in before and after
    const updatedBefore = await eventsOf('calendar_event.updated')
    const moved = await inject({
      connection_id: connection,
      calendar_event_id: first.calendar_event_id,
      start_at: '2026-12-16T09:00:00Z',
      end_at: '2026-12-16T09:45:00Z',
    })
    expect([moved.status, moved.body]).toEqual([
      201,
      { calendar_event_id: first.calendar_event_id, outcome: 'updated' },
    ])
    expect(await eventsOf('calendar_event.updated')).toBe(updatedBefore + 1)
    const moveEvent = (await k.events('calendar_event.updated')).at(-1)!
    const pick = (side: unknown) => [(side as any).start_at, (side as any).end_at]
    expect(pick(moveEvent.before)).toEqual(['2026-12-15T10:00:00.000Z', '2026-12-15T10:30:00.000Z'])
    expect(pick(moveEvent.after)).toEqual(['2026-12-16T09:00:00.000Z', '2026-12-16T09:45:00.000Z'])
    // the stored fields merged in: title and attendees survive a patch of the times only
    const afterMove = await row(first.calendar_event_id)
    expect([afterMove.title, afterMove.location]).toEqual(['Intro call', null])
    expect(await attendeesOf(first.calendar_event_id)).toHaveLength(2)

    // an attendee's response changed by sending the list; the organizer is kept
    const answered = await inject({
      connection_id: connection,
      calendar_event_id: first.calendar_event_id,
      attendees: [{ address: LEAD, response: 'accepted' }],
    })
    expect(answered.body.outcome).toBe('updated')
    const nowPeople = await attendeesOf(first.calendar_event_id)
    expect(nowPeople.find((p) => p.identity === lead.id)!.response).toBe('accepted')
    expect(nowPeople.filter((p) => p.role === 'organizer')).toHaveLength(1)

    // booked_at sent later than stored does not move it
    const bookedBefore = (await row(first.calendar_event_id)).booked_at
    const later = await inject({
      connection_id: connection,
      calendar_event_id: first.calendar_event_id,
      booked_at: '2030-01-01T00:00:00Z',
    })
    expect(later.body.outcome).toBe('unchanged')
    expect((await row(first.calendar_event_id)).booked_at).toBe(bookedBefore)

    // cancel: status cancelled, row kept
    const cancelledEvents = await eventsOf('calendar_event.updated')
    const cancelled = await inject({
      connection_id: connection,
      calendar_event_id: first.calendar_event_id,
      status: 'cancelled',
    })
    expect([cancelled.status, cancelled.body.outcome]).toEqual([201, 'updated'])
    expect((await row(first.calendar_event_id)).status).toBe('cancelled')
    expect(await eventsOf('calendar_event.updated')).toBe(cancelledEvents + 1)

    // the same call again: unchanged, no event
    const total = await eventsOf('calendar_event.updated')
    const again = await inject({
      connection_id: connection,
      calendar_event_id: first.calendar_event_id,
      status: 'cancelled',
    })
    expect([again.status, again.body.outcome]).toEqual([201, 'unchanged'])
    expect(await eventsOf('calendar_event.updated')).toBe(total)

    // restore
    const restored = await inject({
      connection_id: connection,
      calendar_event_id: first.calendar_event_id,
      status: 'confirmed',
    })
    expect([restored.status, restored.body.outcome]).toEqual([201, 'updated'])
    const back = await row(first.calendar_event_id)
    expect([back.status, back.start_at, back.title]).toEqual(['confirmed', '2026-12-16T09:00:00.000Z', 'Intro call'])
    expect(await eventsOf('calendar_event.updated')).toBe(total + 1)
  })
})
