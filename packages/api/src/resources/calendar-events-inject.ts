// `calendar_events.inject` ([[CHN1101]] D8-D11): an agent or a person hands a connector's connection a meeting as if its calendar provider had reported it. Core checks the connection, reads the stored event for a
// change and builds the full desired event; the connector's `injectCalendarEvent` shapes it and captures it through `host.captureEvents`, the capture Google Calendar's run uses (admission, identities that are never
// contacts, the one writer). Only a connector that exists to fabricate meetings declares `injectCalendarEvent` (the sandbox).
import { sql } from 'kysely'
import { z } from 'zod'
import type { CalendarCaptureResult } from '@vibase/connector'
import { defineOperation, readAll, readMaybe, unit, type Row } from '@vibase/storage'
import type { ConnectorHostApi } from '../connectors/host.js'
import type { InstalledConnector } from '../connections/installed.js'
import { ApiError } from '../errors.js'
import type { TenantOperation } from '../registry.js'
import { LOCATION_MAX, TITLE_MAX, storedInstant } from './calendar-events.js'

const ATTENDEES_BESIDE_ORGANIZER = 199
const address = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .max(254)
  .refine((s) => /^[\x21-\x7e]+$/.test(s), 'ASCII mailbox required')
const RESPONSES = ['needs_action', 'accepted', 'declined', 'tentative'] as const
const person = z.strictObject({ address, name: z.string().min(1).max(500).optional() })
const when = z.union([z.iso.datetime({ offset: true }), z.iso.date()])

const body = z.strictObject({
  connection_id: z
    .uuid()
    .describe(
      'A live, active connection of an installed connector that can capture and declares injectCalendarEvent (schema.get lists such a connector with calendar under injects).',
    ),
  calendar_event_id: z
    .uuid()
    .optional()
    .describe(
      'Absent: a new meeting. Present: change this meeting, which this connection must already have (a Vibase calendar event id); only the fields you give change.',
    ),
  title: z.string().min(1).max(TITLE_MAX).optional(),
  location: z.string().min(1).max(LOCATION_MAX).optional(),
  start_at: when
    .optional()
    .describe(
      'When it starts: an ISO date-time with offset, or a date (YYYY-MM-DD) for an all-day meeting. Required for a new meeting; give start_at and end_at together, both date-times or both dates.',
    ),
  end_at: when
    .optional()
    .describe('When it ends; for an all-day meeting the day after its last day (exclusive), as Google Calendar does.'),
  status: z
    .enum(['confirmed', 'tentative', 'cancelled'])
    .optional()
    .describe(
      'Default confirmed for a new meeting, which may not be cancelled. cancelled (alone, with no other field) cancels the meeting and keeps it; confirmed or tentative on a cancelled meeting restores it.',
    ),
  private: z
    .boolean()
    .optional()
    .describe("A private meeting is taken new only when the connection's capture_private_events is on."),
  organizer: person
    .optional()
    .describe("The organizer, who is accepted. Default for a new meeting: the connection's own address."),
  attendees: z
    .array(
      z.strictObject({
        address,
        name: z.string().min(1).max(500).optional(),
        response: z.enum(RESPONSES).optional().describe('Default needs_action.'),
      }),
    )
    .max(ATTENDEES_BESIDE_ORGANIZER)
    .optional()
    .describe(
      'Who else attends, at most 199 beside the organizer. On a change the list given replaces the stored one (the organizer is kept unless organizer is given). An address that is not a contact yet is stored as an identity with no contact.',
    ),
  booked_at: z.iso
    .datetime({ offset: true })
    .optional()
    .describe('When it was booked. Default: now. On a change it only moves a booking earlier.'),
})
type Body = z.infer<typeof body>

const response = z.object({
  calendar_event_id: z.uuid().describe('The meeting created or changed.'),
  outcome: z
    .enum(['created', 'updated', 'unchanged'])
    .describe('unchanged: the call altered nothing and emitted no event.'),
})

const unsupported = (why: string): ApiError =>
  new ApiError(409, 'inject_unsupported', `this connection cannot take an injected meeting: ${why}`)
const invalid = (message: string): ApiError => new ApiError(400, 'validation_error', message)

const SETTING = {
  private: ['a private meeting', 'capture_private_events'],
  // Nobody outside means nobody who could be a contact, so rule 3 refuses it too: both settings admit it ([[CHN983]] D5).
  internal_only: ['a meeting with nobody from outside', 'capture_internal_events and capture_events_without_contact'],
  no_contact: ['a meeting whose outside people are not contacts yet', 'capture_events_without_contact'],
} as const
const BOUND = {
  id_too_long: 'the meeting id is too long',
  no_times: 'the meeting has no usable times',
  too_many_participants: 'the meeting has too many people',
} as const

interface Loaded {
  connection: Row | null
  event: Row | null
  attendees: readonly Row[]
}

interface Person {
  address: string
  name?: string
  role: 'organizer' | 'attendee'
  response: (typeof RESPONSES)[number]
}

const flag = (v: unknown): boolean => v === true || v === 1
const DAY = /^\d{4}-\d{2}-\d{2}$/
const asInstant = (v: string): string => (DAY.test(v) ? `${v}T00:00:00.000Z` : new Date(v).toISOString())

/** What the body alone settles, before anything is read: the 400s of D9 and D10. */
function checkBody(asked: Body): void {
  const { start_at: start, end_at: end } = asked
  const change = asked.calendar_event_id !== undefined
  if ((start === undefined) !== (end === undefined)) throw invalid('start_at and end_at are given together')
  if (start !== undefined && end !== undefined) {
    if (DAY.test(start) !== DAY.test(end)) throw invalid('start_at and end_at are both date-times or both dates')
    const a = storedInstant(asInstant(start))
    const b = storedInstant(asInstant(end))
    if (a === null || b === null) throw invalid('start_at and end_at are out of range')
    if (b < a || (DAY.test(start) && b === a)) throw invalid('end_at must be after start_at')
  }
  if (!change) {
    if (start === undefined) throw invalid('start_at and end_at are required for a new meeting')
    if (asked.status === 'cancelled') throw invalid('a new meeting cannot be cancelled')
  } else if (asked.status === 'cancelled') {
    const others = Object.keys(asked).filter(
      (k) => !['connection_id', 'calendar_event_id', 'status'].includes(k) && asked[k as keyof Body] !== undefined,
    )
    if (others.length > 0) throw invalid(`a cancellation carries no other field (given: ${others.join(', ')})`)
  }
}

export function calendarEventInjectOperation(
  connectors: readonly InstalledConnector[],
  hostFor: ((connector: InstalledConnector) => ConnectorHostApi) | undefined,
): TenantOperation {
  return {
    kind: 'tenant',
    surface: 'api',
    name: 'calendar_events.inject',
    summary: "Inject a meeting into a connector's connection, or change one (the sandbox)",
    description:
      "Creates a meeting on a connector's connection, or changes one the connection already has (move it, cancel it, restore it, change who attends or how they answered), as if its calendar provider had reported it. The connector builds the event and Vibase captures it as Google Calendar events are captured: a new meeting passes the connection's three calendar settings (capture_private_events, capture_internal_events, capture_events_without_contact, all off by default), a change to a meeting the connection has is always applied, and no contact is ever created. Only a connector that fabricates meetings declares injectCalendarEvent (the sandbox; schema.get lists connectors with calendar under injects). Answers 201 with calendar_event_id and outcome (created, updated or unchanged). 400 validation_error for a body that breaks the rules above; 404 not_found for an unknown connection or a calendar_event_id this connection has no source of; 409 inject_unsupported for a deleted connection, one that needs a reconnect, a Google connection, a connector that is not installed or cannot inject meetings, or a connection without capture; 409 inject_not_captured when a setting of the connection (named in the message) kept a new meeting out; 502 connector_failed when the connector threw.",
    tags: ['calendar_events'],
    method: 'post',
    path: '/calendar-events/inject',
    scope: { resource: 'calendar_events', action: 'write' },
    proposal: { eligible: false, reason: 'injecting a meeting fabricates history and is not proposable' },
    validation: 'adapter',
    d1Only: true,
    request: { body },
    response: { status: 201, schema: response },
    prepare: async (env, input, ctx) => {
      const asked = input.body as Body
      checkBody(asked)
      const loaded = await ctx!.read(
        defineOperation<Loaded>({
          name: 'calendar_events.inject.plan',
          mutates: false,
          reads: (qc) => ({
            connection: readMaybe(
              sql<Row>`select c.id, c.connector, c.capabilities, c.status, c.deleted_at, i.value as address from connections c left join identities i on i.id = c.identity_id where c.id = ${asked.connection_id}`.compile(
                qc.db,
              ),
            ),
            ...(asked.calendar_event_id
              ? {
                  event: readMaybe(
                    sql<Row>`select e.id, e.title, e.location, e.start_at, e.end_at, e.all_day, e.status, e.ical_uid, e.booked_at, s.external_id
                      from calendar_events e join calendar_event_sources s on s.event_id = e.id and s.connection_id = ${asked.connection_id}
                      where e.id = ${asked.calendar_event_id}`.compile(qc.db),
                  ),
                  attendees: readAll(
                    sql<Row>`select a.role, a.response, a.name, i.value from calendar_event_attendees a join identities i on i.id = a.identity_id
                      where a.event_id = ${asked.calendar_event_id} and i.deleted_at is null and i.kind = 'email' order by a.role, a.identity_id`.compile(
                      qc.db,
                    ),
                  ),
                }
              : {}),
          }),
          build: (found) =>
            unit({
              steps: [],
              events: [],
              decode: () => ({
                connection: found.maybe('connection'),
                event: asked.calendar_event_id ? found.maybe('event') : null,
                attendees: asked.calendar_event_id ? found.all('attendees') : [],
              }),
            }),
        }),
      )
      const c = loaded.connection
      if (!c) throw new ApiError(404, 'not_found', 'connection not found')
      if (c.deleted_at !== null) throw unsupported('it is disconnected')
      if (c.connector === null) throw unsupported('it is not a connector connection')
      if (c.status !== 'active') throw unsupported(`it is ${String(c.status)}`)
      const connector = connectors.find((i) => i.id === c.connector)
      if (!connector) throw unsupported(`connector "${String(c.connector)}" is not installed`)
      if (typeof connector.injectCalendarEvent !== 'function')
        throw unsupported(`connector "${connector.id}" does not take injected meetings`)
      const capabilities =
        typeof c.capabilities === 'string'
          ? (JSON.parse(c.capabilities) as string[])
          : (c.capabilities as string[] | null)
      if (!capabilities?.includes('capture')) throw unsupported('it does not hold capture')
      if (!hostFor) throw unsupported('this deployment runs no connector')
      const stored = loaded.event
      if (asked.calendar_event_id && !stored)
        throw new ApiError(404, 'not_found', 'the meeting is not one of this connection')

      const event = stored ? change(asked, stored, loaded.attendees) : create(asked, String(c.address ?? ''), env.now)
      const host = hostFor(connector)
      // What the connector hands the host and what capture answered, to say what happened: `injectCalendarEvent` answers nothing.
      const handed: { external_id: string; result: CalendarCaptureResult }[] = []
      const watching: ConnectorHostApi = {
        ...host,
        captureEvents: async (connectionId, events) => {
          const result = await host.captureEvents(connectionId, events)
          const last = events[events.length - 1] as { external_id?: unknown } | undefined
          if (last) handed.push({ external_id: String(last.external_id), result })
          return result
        },
      }
      try {
        await (connector.injectCalendarEvent as (i: unknown, h: unknown) => unknown)(
          {
            connection_id: asked.connection_id,
            ...(stored
              ? {
                  external_id: String(stored.external_id),
                  ...(stored.ical_uid ? { ical_uid: String(stored.ical_uid) } : {}),
                }
              : {}),
            ...event,
          },
          watching,
        )
      } catch (err) {
        console.error(
          `[connector] ${connector.id}: injectCalendarEvent failed (${err instanceof Error ? err.name : 'error'})`,
        )
        throw new ApiError(502, 'connector_failed', 'the connector did not capture the meeting')
      }
      const last = handed[handed.length - 1]
      const result = last?.result
      const outcome = result
        ? result.created > 0
          ? 'created'
          : result.updated > 0
            ? 'updated'
            : result.unchanged > 0
              ? 'unchanged'
              : null
        : null
      if (!last || !result || result.failed > 0 || outcome === null) {
        const reasons = Object.keys(result?.skipped ?? {})
        const refusal = reasons.find((r): r is keyof typeof SETTING => r in SETTING)
        if (refusal) {
          const [what, setting] = SETTING[refusal]
          throw new ApiError(
            409,
            'inject_not_captured',
            `the connection did not take ${what} (rule ${refusal}); turn on ${setting} with connections.update to take it`,
          )
        }
        const bound = reasons.find((r): r is keyof typeof BOUND => r in BOUND)
        if (bound) throw new ApiError(409, 'inject_not_captured', `the meeting was skipped: ${BOUND[bound]} (${bound})`)
        if (result && result.failed > 0) throw new ApiError(502, 'connector_failed', 'the meeting could not be written')
        throw new ApiError(409, 'inject_not_captured', "the connection's calendar capture did not take the meeting")
      }
      const landed = await ctx!.read(
        defineOperation<Row | null>({
          name: 'calendar_events.inject.landed',
          mutates: false,
          reads: (qc) => ({
            row: readMaybe(
              sql<Row>`select s.event_id from calendar_event_sources s where s.connection_id = ${asked.connection_id} and s.external_id = ${last.external_id}`.compile(
                qc.db,
              ),
            ),
          }),
          build: (found) => unit({ steps: [], events: [], decode: () => found.maybe('row') }),
        }),
      )
      if (!landed) throw new ApiError(502, 'connector_failed', 'the connector did not capture the meeting')
      const value = { calendar_event_id: String(landed.event_id), outcome }
      return defineOperation({
        name: 'calendar_events.inject',
        mutates: false,
        reads: () => ({}),
        build: () => unit({ steps: [], events: [], decode: () => value }),
      })
    },
  }
}

const withName = (
  p: { address: string; name?: string | undefined },
  role: Person['role'],
  response: Person['response'],
): Person => ({
  address: p.address,
  ...(p.name ? { name: p.name } : {}),
  role,
  response,
})

/** A new meeting, whole: D9's defaults (organizer the connection's address and accepted, booked now). */
function create(asked: Body, mailbox: string, now: Date) {
  const organizer = asked.organizer ?? { address: mailbox }
  const others = (asked.attendees ?? []).map((a) => withName(a, 'attendee', a.response ?? 'needs_action'))
  const allDay = DAY.test(asked.start_at!)
  return {
    status: asked.status ?? 'confirmed',
    start_at: asInstant(asked.start_at!),
    end_at: asInstant(asked.end_at!),
    all_day: allDay,
    title: asked.title ?? null,
    location: asked.location ?? null,
    private: asked.private ?? false,
    booked_at: new Date(asked.booked_at ?? now).toISOString(),
    attendees: [...(organizer.address ? [withName(organizer, 'organizer', 'accepted')] : []), ...others],
  }
}

/** A change: the stored event with the given fields replacing its own (D9, D10); the connector gets the full result. */
function change(asked: Body, stored: Row, storedAttendees: readonly Row[]) {
  const status = (asked.status ?? String(stored.status)) as 'confirmed' | 'tentative' | 'cancelled'
  const given = Object.keys(asked).filter(
    (k) => !['connection_id', 'calendar_event_id', 'status'].includes(k) && asked[k as keyof Body] !== undefined,
  )
  if (status === 'cancelled' && stored.status === 'cancelled' && given.length > 0)
    throw invalid('a cancelled meeting takes no change but status confirmed or tentative, which restores it')
  const people = storedAttendees.map((a) =>
    withName(
      { address: String(a.value), ...(a.name ? { name: String(a.name) } : {}) },
      a.role === 'organizer' ? 'organizer' : 'attendee',
      a.response as Person['response'],
    ),
  )
  const storedOrganizer = people.find((p) => p.role === 'organizer')
  const organizer = asked.organizer ? withName(asked.organizer, 'organizer', 'accepted') : storedOrganizer
  const others = asked.attendees
    ? asked.attendees.map((a) => withName(a, 'attendee', a.response ?? 'needs_action'))
    : people.filter((p) => p.role === 'attendee')
  const timed = asked.start_at !== undefined
  const booked = (() => {
    const was = String(stored.booked_at)
    if (asked.booked_at === undefined) return was
    const given = new Date(asked.booked_at).toISOString()
    return given < was ? given : was
  })()
  return {
    status,
    start_at: timed ? asInstant(asked.start_at!) : String(stored.start_at),
    end_at: timed ? asInstant(asked.end_at!) : String(stored.end_at),
    all_day: timed ? DAY.test(asked.start_at!) : flag(stored.all_day),
    title: asked.title ?? (stored.title === null ? null : String(stored.title)),
    location: asked.location ?? (stored.location === null ? null : String(stored.location)),
    private: asked.private ?? false,
    booked_at: booked,
    attendees: [...(organizer ? [organizer] : []), ...others],
  }
}
