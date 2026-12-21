// [[CHN983]] D8, D9, [[CHN1101]] D5: one calendar event to [[CORE980]] D16's sync input and the people on it. A Google event becomes a neutral one first, so every provider is held to the same rules. Pure.
import type { CapturedCalendarAttendee, CapturedCalendarEvent } from '@vibase/connector'
import { cutText } from '../../identity/resolve.js'
import { normalizeIdentityValue } from '../../identity/normalize.js'
import {
  ATTENDEES_MAX,
  EXTERNAL_ID_MAX,
  ICAL_UID_MAX,
  LOCATION_MAX,
  NAME_MAX,
  TITLE_MAX,
  storedInstant,
  type CalendarSyncInput,
} from '../../resources/calendar-events.js'
import type { GoogleEvent, GoogleEventAttendee, GoogleEventTime } from './types.js'

/** Someone on the event, by normalised address; the capture turns the address into an identity. */
export interface CalendarParticipant {
  address: string
  role: 'organizer' | 'attendee'
  response: 'needs_action' | 'accepted' | 'declined' | 'tentative'
  name: string | null
}

export type MappedEvent =
  | {
      kind: 'event'
      /** The sync input without its attendees, which need identity ids. */
      fields: Omit<CalendarSyncInput, 'attendees'>
      participants: CalendarParticipant[]
      /** Google's `visibility`, for the admission rules. */
      visibility?: string
    }
  /** An event that cannot be stored whole is left out, never cut. */
  | { kind: 'skip'; reason: 'id_too_long' | 'no_times' | 'too_many_participants' }

const RESPONSES: Record<string, CapturedCalendarAttendee['response']> = {
  needsAction: 'needs_action',
  accepted: 'accepted',
  declined: 'declined',
  tentative: 'tentative',
}

/** The address as identities store it, or null when it does not normalise. A `Name <address>` form ([[CHN1101]] D5: a connector may report people as a header does) is read as its address. */
function addressOf(email: string | undefined): string | null {
  if (!email) return null
  try {
    return normalizeIdentityValue('email', /<([^<>]+)>\s*$/.exec(email)?.[1] ?? email)
  } catch {
    return null
  }
}

/** A date is midnight UTC ([[CORE980]] D3: Google's `end.date` is already the day after the last). */
function instantOf(time: GoogleEventTime | undefined, allDay: boolean): string | undefined {
  if (allDay) return time?.date ? (storedInstant(`${time.date}T00:00:00.000Z`) ?? undefined) : undefined
  return time?.dateTime ? (storedInstant(time.dateTime) ?? undefined) : undefined
}

/**
 * The organizer first, then the other attendees in Google's order; rooms and resources are not people. The organizer is the attendee marked so, else
 * whoever `event.organizer` names: their attendee entry when there is one, else themselves, accepted. Addresses are the provider's own: the neutral mapper
 * normalises them and keeps the first of a repeat.
 */
function attendeesOf(event: GoogleEvent): CapturedCalendarAttendee[] {
  const attendees = event.attendees ?? []
  const named = addressOf(event.organizer?.email)
  const organizer: GoogleEventAttendee | undefined =
    attendees.find((a) => a.organizer === true) ??
    (named === null ? undefined : attendees.find((a) => addressOf(a.email) === named)) ??
    (event.organizer === undefined ? undefined : { ...event.organizer, responseStatus: 'accepted' })
  const people: CapturedCalendarAttendee[] = []
  const add = (a: GoogleEventAttendee, role: CapturedCalendarAttendee['role']) => {
    if (a.resource === true || !a.email) return
    people.push({
      address: a.email,
      role,
      response: RESPONSES[a.responseStatus ?? ''] ?? 'needs_action',
      ...(a.displayName === undefined ? {} : { name: a.displayName }),
    })
  }
  if (organizer) add(organizer, 'organizer')
  for (const a of attendees) if (a !== organizer) add(a, 'attendee')
  return people
}

/** One event, whatever its status: the bounds, cuts and normalisation every provider is held to. */
function mapEvent(event: CapturedCalendarEvent, connectionId: string): MappedEvent {
  if (event.external_id.length > EXTERNAL_ID_MAX) return { kind: 'skip', reason: 'id_too_long' }
  const start = event.start_at === undefined ? null : storedInstant(event.start_at)
  const end = event.end_at === undefined ? null : storedInstant(event.end_at)
  if (start === null || end === null) return { kind: 'skip', reason: 'no_times' }
  const people = new Map<string, CalendarParticipant>()
  let organized = false
  for (const a of event.attendees) {
    const address = addressOf(a.address)
    if (address === null || people.has(address)) continue
    // At most one organizer: the first marked is kept, a later one is an attendee.
    const role: CalendarParticipant['role'] = a.role === 'organizer' && !organized ? 'organizer' : 'attendee'
    organized ||= role === 'organizer'
    people.set(address, { address, role, response: a.response, name: cutText(a.name, NAME_MAX) ?? null })
  }
  if (people.size > ATTENDEES_MAX) return { kind: 'skip', reason: 'too_many_participants' }
  const booked = event.booked_at === undefined ? null : storedInstant(event.booked_at)
  return {
    kind: 'event',
    fields: {
      connection_id: connectionId,
      external_id: event.external_id,
      ...(event.ical_uid && event.ical_uid.length <= ICAL_UID_MAX ? { ical_uid: event.ical_uid } : {}),
      title: cutText(event.title ?? undefined, TITLE_MAX) ?? null,
      start_at: start,
      end_at: end,
      all_day: event.all_day === true,
      status: event.status,
      location: cutText(event.location ?? undefined, LOCATION_MAX) ?? null,
      ...(booked === null ? {} : { booked_at: booked }),
    },
    participants: [...people.values()],
    ...(event.private === true ? { visibility: 'private' } : {}),
  }
}

/**
 * [[CHN1101]] D5: a neutral calendar event to the sync input and the people on it. A cancelled one is answered `null`: its fields are the stored event's
 * (the capture reads them), so nothing of it is mapped and its times and people may be missing.
 */
export function mapCapturedEvent(event: CapturedCalendarEvent, connectionId: string): MappedEvent | null {
  return event.status === 'cancelled' ? null : mapEvent(event, connectionId)
}

/** A Google event as a neutral one, mapped by the same rules. */
export function mapGoogleEvent(event: GoogleEvent, connectionId: string): MappedEvent {
  const allDay = event.start?.date !== undefined
  const start = instantOf(event.start, allDay)
  const end = instantOf(event.end, allDay)
  // Every occurrence of a series carries the series' UID, and the sync would fold them all into one event (983.23).
  const uid = event.recurringEventId === undefined ? event.iCalUID : undefined
  const mapped = mapEvent(
    {
      external_id: event.id,
      ...(uid === undefined ? {} : { ical_uid: uid }),
      status: event.status === 'tentative' || event.status === 'cancelled' ? event.status : 'confirmed',
      ...(start === undefined ? {} : { start_at: start }),
      ...(end === undefined ? {} : { end_at: end }),
      all_day: allDay,
      title: event.summary ?? null,
      location: cutText(event.location, LOCATION_MAX) ?? event.hangoutLink ?? null,
      ...(event.created === undefined ? {} : { booked_at: event.created }),
      attendees: attendeesOf(event),
    },
    connectionId,
  )
  // The admission rules read Google's own `visibility` (`confidential` is private as well).
  return mapped.kind === 'event' && event.visibility !== undefined
    ? { ...mapped, visibility: event.visibility }
    : mapped
}
