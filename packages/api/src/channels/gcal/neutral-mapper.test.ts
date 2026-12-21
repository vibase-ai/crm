import type { CapturedCalendarEvent } from '@vibase/connector'
import { describe, expect, it } from 'vitest'
import { mapCapturedEvent, mapGoogleEvent, type MappedEvent } from './mapper.js'
import { timed } from './test/events.js'

// [[CHN1101]] group 2 (D5): the neutral event's mapper. Pure. The reference is today's `mapGoogleEvent`: the same bounds, cuts and normalisation, so the two paths cannot disagree on what an event is.
const CONNECTION = '00000000-0000-7000-8000-0000000000c1'
const base: CapturedCalendarEvent = {
  external_id: 'ev-1',
  ical_uid: 'ev-1@sandbox.invalid',
  status: 'confirmed',
  start_at: '2026-12-15T10:00:00.000Z',
  end_at: '2026-12-15T10:30:00.000Z',
  title: 'Intro call',
  location: 'Room 4',
  attendees: [
    { address: 'owner@acme.test', role: 'organizer', response: 'accepted' },
    { address: 'lead@prospect.test', name: 'Lee Lead', role: 'attendee', response: 'needs_action' },
  ],
}
const map = (over: Partial<CapturedCalendarEvent> = {}) => mapCapturedEvent({ ...base, ...over }, CONNECTION)
const mapped = (over: Partial<CapturedCalendarEvent> = {}): Extract<MappedEvent, { kind: 'event' }> => {
  const out = map(over)
  if (out === null || out.kind !== 'event') throw new Error(`expected an event, got ${JSON.stringify(out)}`)
  return out
}
const addresses = (over: Partial<CapturedCalendarEvent> = {}) => mapped(over).participants.map((p) => p.address)

describe('the neutral event’s mapper (D5)', () => {
  it('maps a timed event whole to the sync input without its attendees', () => {
    expect(mapped().fields).toStrictEqual({
      connection_id: CONNECTION,
      external_id: 'ev-1',
      ical_uid: 'ev-1@sandbox.invalid',
      title: 'Intro call',
      start_at: '2026-12-15T10:00:00.000Z',
      end_at: '2026-12-15T10:30:00.000Z',
      all_day: false,
      status: 'confirmed',
      location: 'Room 4',
    })
    expect(mapped().participants).toEqual([
      { address: 'owner@acme.test', role: 'organizer', response: 'accepted', name: null },
      { address: 'lead@prospect.test', role: 'attendee', response: 'needs_action', name: 'Lee Lead' },
    ])
  })

  it('carries all_day, booked_at and private (as the admission rule reads it)', () => {
    const out = mapped({ all_day: true, booked_at: '2026-12-11T10:02:11+01:00', private: true })
    expect(out.fields).toMatchObject({ all_day: true, booked_at: '2026-12-11T09:02:11.000Z' })
    expect(out.visibility).toBe('private')
    expect(mapped().visibility).toBeUndefined()
  })

  it('normalises mixed-case and Name <address> addresses', () => {
    expect(
      addresses({ attendees: [{ address: 'Lee.Lead@Prospect.TEST', role: 'attendee', response: 'accepted' }] }),
    ).toEqual(['lee.lead@prospect.test'])
    expect(
      addresses({ attendees: [{ address: 'Lee Lead <LEE@prospect.test>', role: 'attendee', response: 'accepted' }] }),
    ).toEqual(['lee@prospect.test'])
  })

  it('leaves out an address that does not normalise, and keeps the first of a repeated one', () => {
    expect(
      addresses({
        attendees: [
          { address: 'not an address', role: 'organizer', response: 'accepted' },
          { address: 'a@x.test', name: 'First', role: 'attendee', response: 'accepted' },
          { address: 'A@X.test', name: 'Second', role: 'attendee', response: 'declined' },
        ],
      }),
    ).toEqual(['a@x.test'])
    expect(
      mapped({
        attendees: [
          { address: 'a@x.test', name: 'First', role: 'attendee', response: 'accepted' },
          { address: 'A@X.test', name: 'Second', role: 'attendee', response: 'declined' },
        ],
      }).participants,
    ).toEqual([{ address: 'a@x.test', role: 'attendee', response: 'accepted', name: 'First' }])
  })

  it('keeps at most one organizer: a second one is an attendee', () => {
    expect(
      mapped({
        attendees: [
          { address: 'a@x.test', role: 'organizer', response: 'accepted' },
          { address: 'b@x.test', role: 'organizer', response: 'accepted' },
        ],
      }).participants.map((p) => [p.address, p.role]),
    ).toEqual([
      ['a@x.test', 'organizer'],
      ['b@x.test', 'attendee'],
    ])
  })

  it('cuts the title to 500 and the location to 1,000, never in the middle of a character, and trims names to 500', () => {
    const out = mapped({
      title: `${'t'.repeat(499)}😀`,
      location: 'l'.repeat(2000),
      attendees: [{ address: 'a@x.test', name: ` ${'n'.repeat(600)} `, role: 'attendee', response: 'accepted' }],
    })
    expect(out.fields.title).toBe('t'.repeat(499))
    expect(out.fields.location).toBe('l'.repeat(1000))
    expect(out.participants[0]!.name).toBe('n'.repeat(500))
    expect(mapped({ title: '  ', location: null }).fields).toMatchObject({ title: null, location: null })
  })

  it('skips an id of 1,025 characters, and maps one of 1,024', () => {
    expect(map({ external_id: 'x'.repeat(1025) })).toEqual({ kind: 'skip', reason: 'id_too_long' })
    expect(mapped({ external_id: 'x'.repeat(1024) }).fields.external_id).toHaveLength(1024)
  })

  it('skips a non-cancelled event without times, and one whose times do not parse', () => {
    expect(map({ start_at: undefined })).toEqual({ kind: 'skip', reason: 'no_times' })
    expect(map({ end_at: undefined })).toEqual({ kind: 'skip', reason: 'no_times' })
    expect(map({ start_at: 'not a time' })).toEqual({ kind: 'skip', reason: 'no_times' })
  })

  it('skips an event of 201 participants and keeps 200; rooms of repeats do not count', () => {
    const people = (n: number): CapturedCalendarEvent['attendees'] =>
      Array.from({ length: n }, (_, i) => ({ address: `p${i}@x.test`, role: 'attendee', response: 'accepted' }))
    expect(map({ attendees: people(201) })).toEqual({ kind: 'skip', reason: 'too_many_participants' })
    expect(mapped({ attendees: people(200) }).participants).toHaveLength(200)
    expect(mapped({ attendees: [...people(200), ...people(5)] }).participants).toHaveLength(200)
  })

  it('accepts a cancelled event without times or people, and answers it as a cancellation (null), as Google’s is', () => {
    expect(map({ status: 'cancelled', start_at: undefined, end_at: undefined, attendees: [] })).toBeNull()
  })

  it('leaves out an ical_uid over 1,000 characters', () => {
    expect(Object.hasOwn(mapped({ ical_uid: 'u'.repeat(1001) }).fields, 'ical_uid')).toBe(false)
  })
})

describe('Google’s mapper is the neutral one over a Google event (D5)', () => {
  it('maps a timed Google event to what the neutral mapper maps its neutral twin to', () => {
    const google = mapGoogleEvent(timed, CONNECTION)
    const twin = mapCapturedEvent(
      {
        external_id: timed.id,
        ical_uid: timed.iCalUID!,
        status: 'confirmed',
        start_at: '2026-12-15T10:00:00.000Z',
        end_at: '2026-12-15T10:30:00.000Z',
        title: 'Intro call',
        location: 'https://zoom.test/j/123456',
        booked_at: '2026-12-11T09:02:11.000Z',
        attendees: [
          { address: 'owner@acme.test', name: 'Olive Owner', role: 'organizer', response: 'accepted' },
          { address: 'lead@prospect.test', name: 'Lee Lead', role: 'attendee', response: 'needs_action' },
        ],
      },
      CONNECTION,
    )
    expect(google).toMatchObject({ kind: 'event', fields: (twin as { fields: unknown }).fields })
    expect((google as { participants: unknown }).participants).toEqual((twin as { participants: unknown }).participants)
  })
})
