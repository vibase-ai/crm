// CHN1134 group 3: mapping a Zernio message (D16) from fixtures in CHN212's recorded shapes, with invented numbers and text.
import { describe, expect, it } from 'vitest'
import { attachmentRefs, mapMessage, mapMessages } from './map.js'
import { CONVERSATION_ID, conversation, message, outgoing, OTHER_NUMBER, OWN_NUMBER } from './fixtures.js'

const map = (m: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  mapMessage({ message: m, conversation: conversation(), ownNumber: OWN_NUMBER, ...over })
const mapped = (m: Record<string, unknown>, over: Record<string, unknown> = {}) => {
  const r = map(m, over)
  if (r.kind !== 'message') throw new Error(`skipped: ${r.reason}`)
  return r.message
}

describe('CHN213 D16 mapping', () => {
  it('an incoming message: the wamid is the external and provider id, the conversation id the thread, participants from the counterpart to the own number', () => {
    const m = mapped(message())
    expect(m).toMatchObject({
      channel: 'whatsapp',
      provider_message_id: message().id,
      external_id: message().id,
      provider_thread_id: CONVERSATION_ID,
      in_reply_to: null,
      thread_hints: [],
      subject: null,
      occurred_at: '2026-12-01T09:00:00.000Z',
      sent_by_connection: false,
      text: 'Hello, is the table for Friday still open?',
      participants: [
        { kind: 'phone', value: OTHER_NUMBER, name: 'Ana Example', role: 'from' },
        { kind: 'phone', value: OWN_NUMBER, role: 'to' },
      ],
    })
  })
  it('an outgoing message: participants reversed (the counterpart from the conversation, never the business name) and sent by the connection', () => {
    const m = mapped(outgoing())
    expect(m.sent_by_connection).toBe(true)
    expect(m.participants).toEqual([
      { kind: 'phone', value: OWN_NUMBER, role: 'from' },
      { kind: 'phone', value: OTHER_NUMBER, role: 'to' },
    ])
    expect(JSON.stringify(m.participants)).not.toContain('Acme Support')
  })
  it('a quoted reply names the quoted wamid, from the event metadata or the message metadata', () => {
    expect(mapped(message(), { metadata: { quotedMessageId: 'wamid.Q1' } }).in_reply_to).toBe('wamid.Q1')
    expect(mapped(message({ metadata: { quotedMessageId: 'wamid.Q2' } })).in_reply_to).toBe('wamid.Q2')
  })
  it('a media-only message has empty text and its attachments as passed', () => {
    const bytes = new Uint8Array([1, 2, 3])
    const m = mapped(message({ message: null }), { attachments: [{ mime_type: 'image/jpeg', bytes, name: 'a.jpg' }] })
    expect(m.text).toBe('')
    expect(m.attachments).toEqual([{ mime_type: 'image/jpeg', bytes, name: 'a.jpg' }])
  })
  it('original is the message JSON, as bytes of application/json', () => {
    const m = mapped(message())
    expect(m.original.ext).toBe('json')
    expect(m.original.content_type).toBe('application/json')
    expect(JSON.parse(new TextDecoder().decode(m.original.bytes))).toEqual(message())
  })
  it('the counterpart of an incoming message with no phone number is skipped, never guessed from a business-scoped id', () => {
    const scoped = { senderPhoneNumber: undefined, senderId: 'US.13491208655302741918' }
    const r = map(message(scoped), {
      conversation: conversation({
        participantId: 'US.13491208655302741918',
        platformConversationId: 'US.13491208655302741918',
      }),
    })
    expect(r).toEqual({ kind: 'skipped', reason: 'no_phone_number' })
  })
  it('a group conversation is skipped', () => {
    const r = map(message(), {
      conversation: conversation({
        platformConversationId: '120363000000000001@g.us',
        participantId: '120363000000000001@g.us',
      }),
    })
    expect(r).toEqual({ kind: 'skipped', reason: 'group' })
  })
  it('skips are counted by reason across a list, and the rest map', () => {
    const group = conversation({ participantId: '1203@g.us' })
    const list = [
      message(),
      message({ id: 'wamid.2' }),
      message({ id: 'wamid.3' }),
      message({ id: 'wamid.4', senderPhoneNumber: undefined, senderId: 'US.99' }),
    ]
    const out = mapMessages(list, (m) => ({
      message: m,
      conversation:
        m.id === 'wamid.3'
          ? group
          : m.id === 'wamid.4'
            ? conversation({ participantId: 'US.99', platformConversationId: 'US.99' })
            : conversation(),
      ownNumber: OWN_NUMBER,
    }))
    expect(out.messages.map((m) => m.provider_message_id)).toEqual([message().id, 'wamid.2'])
    expect(out.skipped).toEqual({ group: 1, no_phone_number: 1 })
  })
  it('lists the attachments that have a url, with the name and mime type Zernio gives', () => {
    expect(
      attachmentRefs(
        message({
          attachments: [
            { type: 'image', url: '/api/v1/whatsapp/media/m1', mimeType: 'image/jpeg' },
            { type: 'sticker' },
          ],
        }),
      ),
    ).toEqual([{ url: '/api/v1/whatsapp/media/m1', mimeType: 'image/jpeg' }])
  })
})
