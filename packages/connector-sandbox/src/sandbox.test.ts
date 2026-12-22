import { describe, expect, it } from 'vitest'
import { createFakeHost, type CapturedMessage } from '@vibase/connector'
import sandbox from './index.js'

// [[CHN1071]] D23: the sandbox keeps no state and builds RFC-shaped messages; the host's capture is the only thing it calls. [[CHN1072]] 1070.9: the tests run on the kit's fake host, the one an author's own tests use.
const fakeHost = () => {
  const host = createFakeHost({
    connections: [{ id: 'c1', capabilities: ['capture', 'send'], address: 'own@sandbox.test' }],
  })
  return { host, captured: host.recorded.captures }
}
const text = (m: CapturedMessage) => new TextDecoder().decode(m.original.bytes)

describe('the sandbox declaration', () => {
  it('is provider sandbox, connector sandbox, email and calendar, capture and send, with no ingress and no settings', () => {
    expect(sandbox).toMatchObject({
      kind: 'vibase.connector',
      id: 'sandbox',
      channels: ['email', 'calendar'],
      capabilities: ['capture', 'send'],
    })
    expect(sandbox.injectCalendarEvent).toBeTypeOf('function')
    expect(sandbox.provider.id).toBe('sandbox')
    expect(sandbox.provider.ingress).toBeUndefined()
    expect(sandbox.provider.settings).toBeUndefined()
    expect(sandbox.inject).toBeTypeOf('function')
    expect(sandbox.send).toBeTypeOf('function')
    expect(sandbox.disconnected).toBeUndefined()
    expect(sandbox.reconcile).toBeUndefined()
  })
  it('connects any address, lower-cased as the account, with the requested capabilities and no credential', async () => {
    expect(
      await sandbox.connect({ address: 'Ann@Example.TEST', capabilities: ['capture', 'send'] }, createFakeHost()),
    ).toEqual({
      account_id: 'ann@example.test',
      capabilities: ['capture', 'send'],
    })
    expect(await sandbox.connect({ address: 'a@b.test', capabilities: ['capture'] }, createFakeHost())).toEqual({
      account_id: 'a@b.test',
      capabilities: ['capture'],
    })
  })
})

describe('inject', () => {
  const input = {
    connection_id: 'c1',
    from: { address: 'Sender@Example.test', name: 'The Sender' },
    to: ['own@sandbox.test'],
    subject: 'Hello',
    text: 'Body text',
    occurred_at: '2026-12-01T10:00:00.000Z',
  }
  it('captures one RFC-shaped inbound message through the host, with a fresh Message-ID at sandbox.invalid and the raw .eml', async () => {
    const { host, captured } = fakeHost()
    await sandbox.inject!(input, host)
    expect(captured).toHaveLength(1)
    const m = captured[0]!.messages[0]!
    expect(captured[0]!.connection_id).toBe('c1')
    expect(m.external_id).toMatch(/^[0-9a-f-]+@sandbox\.invalid$/)
    expect(m).toMatchObject({
      sent_by_connection: false,
      in_reply_to: null,
      thread_hints: [],
      occurred_at: '2026-12-01T10:00:00.000Z',
      subject: 'Hello',
      text: 'Body text',
      attachments: [],
      original: { ext: 'eml', content_type: 'message/rfc822' },
    })
    expect(m.participants).toEqual([
      { kind: 'email', value: 'sender@example.test', name: 'The Sender', role: 'from' },
      { kind: 'email', value: 'own@sandbox.test', role: 'to' },
    ])
    const raw = text(m)
    expect(raw).toContain(`Message-ID: <${m.external_id}>`)
    expect(raw).toContain('Subject: Hello')
    expect(raw).toContain('Body text')
    expect(raw).not.toContain('In-Reply-To')
  })
  it('each call mints a fresh Message-ID and provider ids', async () => {
    const { host, captured } = fakeHost()
    await sandbox.inject!(input, host)
    await sandbox.inject!(input, host)
    const [a, b] = captured.map((c) => c.messages[0]!)
    expect(a!.external_id).not.toBe(b!.external_id)
    expect(a!.provider_message_id).not.toBe(b!.provider_message_id)
  })
  it('a reply carries In-Reply-To and References from the resolved message, and its hints', async () => {
    const { host, captured } = fakeHost()
    await sandbox.inject!(
      {
        ...input,
        in_reply_to: {
          external_id: 'parent@sandbox.invalid',
          thread_hints: ['parent@sandbox.invalid', 'root@sandbox.invalid'],
        },
      },
      host,
    )
    const m = captured[0]!.messages[0]!
    expect(m.in_reply_to).toBe('parent@sandbox.invalid')
    expect(m.thread_hints).toEqual(['parent@sandbox.invalid', 'root@sandbox.invalid'])
    const raw = text(m)
    expect(raw).toContain('In-Reply-To: <parent@sandbox.invalid>')
    expect(raw).toContain('References: <root@sandbox.invalid> <parent@sandbox.invalid>')
  })
})

describe('send', () => {
  const post = {
    from: 'own@sandbox.test',
    to: ['ann@example.test'],
    cc: [],
    bcc: [],
    subject: 'Re: Hello',
    text: 'The reply',
    client_ref: 'exec-1@sandbox.test',
    provider_thread_id: null,
    provider_anchor_id: null,
    anchor_external_id: 'parent@sandbox.invalid',
    in_reply_to: 'parent@sandbox.invalid',
    references: ['parent@sandbox.invalid'],
  }
  it('answers sent at once with a fresh provider id and captures its outbound copy with the client_ref as external id', async () => {
    const { host, captured } = fakeHost()
    const out = await sandbox.send!({ connection_id: 'c1', channel: 'email', post, client_ref: post.client_ref }, host)
    expect(out).toMatchObject({ kind: 'sent', result: { provider_message_id: expect.any(String) } })
    const m = captured[0]!.messages[0]!
    expect(captured[0]!.connection_id).toBe('c1')
    expect(m).toMatchObject({
      sent_by_connection: true,
      external_id: 'exec-1@sandbox.test',
      in_reply_to: 'parent@sandbox.invalid',
      thread_hints: ['parent@sandbox.invalid'],
      subject: 'Re: Hello',
      text: 'The reply',
    })
    expect(m.participants.map((p) => [p.role, p.value])).toEqual([
      ['from', 'own@sandbox.test'],
      ['to', 'ann@example.test'],
    ])
    expect(text(m)).toContain('Message-ID: <exec-1@sandbox.test>')
  })
  it('keeps no state: a second send of the same client_ref is captured again as the host decides (existing)', async () => {
    const { host, captured } = fakeHost()
    await sandbox.send!({ connection_id: 'c1', channel: 'email', post, client_ref: post.client_ref }, host)
    await sandbox.send!({ connection_id: 'c1', channel: 'email', post, client_ref: post.client_ref }, host)
    expect(captured).toHaveLength(2)
    expect(captured[0]!.messages[0]!.provider_message_id).toBe(captured[1]!.messages[0]!.provider_message_id)
  })
})

// [[CHN1101]] group 7 (D6, D7): the calendar half, on the kit's fake host.
describe('injectCalendarEvent', () => {
  const calendarHost = () =>
    createFakeHost({ connections: [{ id: 'c1', capabilities: ['capture'], address: 'own@sandbox.test' }] })
  const input = {
    connection_id: 'c1',
    status: 'confirmed' as const,
    start_at: '2026-12-15T10:00:00.000Z',
    end_at: '2026-12-15T10:30:00.000Z',
    title: 'Intro call',
    location: 'Room 4',
    private: false,
    booked_at: '2026-12-11T09:00:00.000Z',
    attendees: [
      { address: 'own@sandbox.test', role: 'organizer' as const, response: 'accepted' as const },
      { address: 'lead@example.test', name: 'Lee', role: 'attendee' as const, response: 'needs_action' as const },
    ],
  }
  it('captures a new event in one captureEvents call with a sandbox-<uuid> id, a <uuid>@sandbox.invalid UID and the input’s fields', async () => {
    const host = calendarHost()
    await sandbox.injectCalendarEvent!(input, host)
    expect(host.recorded.eventCaptures).toHaveLength(1)
    const call = host.recorded.eventCaptures[0]!
    expect(call.connection_id).toBe('c1')
    expect(call.events).toHaveLength(1)
    const event = call.events[0]!
    expect(event.external_id).toMatch(/^sandbox-[0-9a-f-]{36}$/)
    expect(event.ical_uid).toMatch(/^[0-9a-f-]{36}@sandbox\.invalid$/)
    expect(event).toMatchObject({
      status: 'confirmed',
      start_at: input.start_at,
      end_at: input.end_at,
      title: 'Intro call',
      location: 'Room 4',
      private: false,
      booked_at: input.booked_at,
      attendees: input.attendees,
    })
    expect(host.recorded.captures).toEqual([])
  })
  it('a change reuses the given external_id and ical_uid, and carries the new times', async () => {
    const host = calendarHost()
    await sandbox.injectCalendarEvent!(
      {
        ...input,
        external_id: 'sandbox-0000',
        ical_uid: 'abcd@sandbox.invalid',
        start_at: '2026-12-16T10:00:00.000Z',
        end_at: '2026-12-16T10:30:00.000Z',
      },
      host,
    )
    expect(host.recorded.eventCaptures[0]!.events[0]).toMatchObject({
      external_id: 'sandbox-0000',
      ical_uid: 'abcd@sandbox.invalid',
      start_at: '2026-12-16T10:00:00.000Z',
    })
  })
  it('a cancellation is handed over as a cancelled event with the given ids', async () => {
    const host = calendarHost()
    await sandbox.injectCalendarEvent!(
      { ...input, status: 'cancelled', external_id: 'sandbox-0000', ical_uid: 'abcd@sandbox.invalid' },
      host,
    )
    expect(host.recorded.eventCaptures[0]!.events[0]).toMatchObject({
      status: 'cancelled',
      external_id: 'sandbox-0000',
    })
  })
  it('keeps no state: two calls mint different ids and nothing carries over', async () => {
    const host = calendarHost()
    await sandbox.injectCalendarEvent!(input, host)
    await sandbox.injectCalendarEvent!(input, host)
    const [a, b] = host.recorded.eventCaptures.map((c) => c.events[0]!)
    expect(a!.external_id).not.toBe(b!.external_id)
    expect(a!.ical_uid).not.toBe(b!.ical_uid)
  })
  it('the host’s refusal reaches the caller', async () => {
    const host = createFakeHost({ connections: [{ id: 'c1', capabilities: ['send'] }] })
    await expect(sandbox.injectCalendarEvent!(input, host)).rejects.toMatchObject({ code: 'capability_missing' })
  })
})
