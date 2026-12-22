// Mapping a Zernio v2 message to a captured message (CHN213 D16). A webhook (`message.received`, `message.sent`) and, later, the conversation's message list carry the same `Message` object, so one mapper serves both.
// A message whose counterpart has no phone number, and a group conversation, are skipped and counted, never guessed.
import type { CapturedAttachment, CapturedMessage } from '@vibase/connector'
import { e164Of, isRecord, type ZernioJson } from './zernio.js'

/** What the mapper reads of the conversation beside a webhook's message (`data.conversation`): the other side's id on the platform. */
export interface ZernioConversationRef {
  id?: string
  platformConversationId?: string
  participantId?: string | null
}

export type SkipReason = 'group' | 'no_phone_number' | 'invalid_time'

export type Mapped = { kind: 'message'; message: CapturedMessage } | { kind: 'skipped'; reason: SkipReason }

const enc = new TextEncoder()
const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

/** WhatsApp group ids end in `@g.us`; a conversation that says it is a group is one too. */
function isGroup(message: ZernioJson, conv: ZernioConversationRef | undefined): boolean {
  const ids = [conv?.participantId, conv?.platformConversationId, message.conversationId]
  return ids.some((id) => typeof id === 'string' && id.includes('@g.us')) || message.isGroup === true
}

/** The counterpart's number: an incoming message's own `senderPhoneNumber`, else the id of the other side when that is a number (WhatsApp's `participantId` and `platformConversationId`, CHN212 E3, E4). */
function counterpartOf(message: ZernioJson, conv: ZernioConversationRef | undefined): string | null {
  const incoming = message.direction === 'incoming'
  const candidates = incoming
    ? [message.senderPhoneNumber, message.senderId, conv?.participantId, conv?.platformConversationId]
    : [conv?.participantId, conv?.platformConversationId]
  for (const c of candidates) {
    const phone = e164Of(c)
    // A business-scoped id (`US.1234...`) has a dot and letters: only a run of digits (with an optional `+`) is a number.
    if (phone !== null && typeof c === 'string' && /^\+?[\d\s().-]+$/.test(c)) return phone
  }
  return null
}

/** The quoted message's `wamid`, wherever Zernio carries it: the event's `data.metadata` or the message's own `metadata` (`quotedMessageId`). */
function quotedOf(message: ZernioJson, eventMetadata: unknown): string | null {
  for (const m of [eventMetadata, message.metadata])
    if (isRecord(m) && typeof m.quotedMessageId === 'string' && m.quotedMessageId !== '') return m.quotedMessageId
  return null
}

/** The instant of the message: `sentAt` (the platform's), else `createdAt`; null when neither is a date. */
function instantOf(message: ZernioJson): string | null {
  for (const v of [message.sentAt, message.createdAt]) {
    if (typeof v !== 'string') continue
    const at = Date.parse(v)
    if (!Number.isNaN(at)) return new Date(at).toISOString()
  }
  return null
}

/**
 * Maps one message. `ownNumber` is the connection's own number (E.164); `attachments` are the bytes already fetched for the message's attachments, in order. Pure: the caller fetches, so a test passes bytes in.
 */
export function mapMessage(input: {
  message: ZernioJson
  conversation?: ZernioConversationRef | undefined
  metadata?: unknown
  ownNumber: string
  attachments?: readonly CapturedAttachment[]
}): Mapped {
  const { message, conversation: conv } = input
  if (isGroup(message, conv)) return { kind: 'skipped', reason: 'group' }
  const counterpart = counterpartOf(message, conv)
  if (counterpart === null) return { kind: 'skipped', reason: 'no_phone_number' }
  const occurred = instantOf(message)
  if (occurred === null) return { kind: 'skipped', reason: 'invalid_time' }
  const outgoing = message.direction === 'outgoing'
  const name = outgoing ? undefined : text(message.senderName)
  const own = { kind: 'phone' as const, value: input.ownNumber }
  const them = { kind: 'phone' as const, value: counterpart, ...(name === undefined ? {} : { name }) }
  const wamid = String(message.id)
  return {
    kind: 'message',
    message: {
      channel: 'whatsapp',
      provider_message_id: wamid,
      provider_thread_id: String(message.conversationId ?? conv?.id ?? ''),
      external_id: wamid,
      in_reply_to: quotedOf(message, input.metadata),
      thread_hints: [],
      occurred_at: occurred,
      subject: null,
      participants: outgoing
        ? [
            { ...own, role: 'from' },
            { ...them, role: 'to' },
          ]
        : [
            { ...them, role: 'from' },
            { ...own, role: 'to' },
          ],
      sent_by_connection: outgoing,
      text: text(message.message) ?? '',
      attachments: [...(input.attachments ?? [])],
      original: { bytes: enc.encode(JSON.stringify(message)), ext: 'json', content_type: 'application/json' },
    },
  }
}

/** The attachments a message lists: `url` and a name, type and mime type where Zernio gives them. */
export function attachmentRefs(message: ZernioJson): Array<{ url: string; name?: string; mimeType?: string }> {
  const list = Array.isArray(message.attachments) ? message.attachments : []
  return list.flatMap((a) => {
    if (!isRecord(a) || typeof a.url !== 'string' || a.url === '') return []
    return [
      {
        url: a.url,
        ...(typeof a.name === 'string' && a.name !== '' ? { name: a.name } : {}),
        ...(typeof a.mimeType === 'string' && a.mimeType !== '' ? { mimeType: a.mimeType } : {}),
      },
    ]
  })
}

/** Counts of skipped messages by reason, as `mapMessages` reports them. */
export type SkipCounts = Partial<Record<SkipReason, number>>

/** Maps a list (the list endpoint of #1126 uses it): the messages, and what was skipped by reason. */
export function mapMessages(
  messages: readonly ZernioJson[],
  each: (m: ZernioJson) => Parameters<typeof mapMessage>[0],
): { messages: CapturedMessage[]; skipped: SkipCounts } {
  const out: CapturedMessage[] = []
  const skipped: SkipCounts = {}
  for (const m of messages) {
    const mapped = mapMessage(each(m))
    if (mapped.kind === 'message') out.push(mapped.message)
    else skipped[mapped.reason] = (skipped[mapped.reason] ?? 0) + 1
  }
  return { messages: out, skipped }
}
