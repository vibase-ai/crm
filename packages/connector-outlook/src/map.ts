import type { CapturedAttachment, CapturedMessage, CapturedParticipant } from '@vibase/connector'

// [[CHN211]] D16: Graph's `message` (with `internetMessageHeaders`) as the kit's `CapturedMessage`. Keys match Gmail's, so the same mail is one message wherever it is captured. Pure: the reads are `read.ts`'s.

/** Core's `ATTACHMENT_MAX_BYTES` (50 MiB): an attachment over it is skipped, as the pipeline skips it, without being fetched. */
export const ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024
export type Folder = 'inbox' | 'sent'
export interface MapInput {
  connectionId: string
  folder: Folder
  /** `GET /me/messages/{id}` as Graph answers it. */
  message: Record<string, unknown>
  /** `GET /me/messages/{id}/$value`: the MIME. */
  mime: Uint8Array
  attachments: readonly CapturedAttachment[]
}
export type Mapped = { kind: 'mapped'; message: CapturedMessage } | { kind: 'skipped'; reason: string }

const MAX_HINTS = 20
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

/** The `<id>` tokens of a Message-ID list header, without brackets. */
const idTokens = (v: string | undefined): string[] =>
  v === undefined ? [] : [...v.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1] as string)

function header(headers: unknown, name: string): string | undefined {
  if (!Array.isArray(headers)) return undefined
  for (const h of headers)
    if (isRecord(h) && typeof h.name === 'string' && h.name.toLowerCase() === name && typeof h.value === 'string')
      return h.value
  return undefined
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
/** A plain-text rendition of an HTML body: blocks and breaks become line breaks, tags go, the common entities are decoded. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, e: string) => {
      if (e[0] === '#') {
        const code = e[1]?.toLowerCase() === 'x' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10)
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
      }
      return ENTITIES[e.toLowerCase()] ?? whole
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function people(list: unknown, role: CapturedParticipant['role']): CapturedParticipant[] {
  if (!Array.isArray(list)) return []
  const out: CapturedParticipant[] = []
  for (const r of list) {
    const e = isRecord(r) && isRecord(r.emailAddress) ? r.emailAddress : undefined
    const address = text(e?.address)
    if (address === undefined || !address.includes('@')) continue
    const name = text(e?.name)
    out.push({ kind: 'email', value: address, ...(name === undefined ? {} : { name }), role })
  }
  return out
}

export function mapMessage(input: MapInput): Mapped {
  const m = input.message
  if (m.isDraft === true) return { kind: 'skipped', reason: 'draft' }
  const id = text(m.id)
  const conversationId = text(m.conversationId)
  if (id === undefined || conversationId === undefined) return { kind: 'skipped', reason: 'no_id' }
  const from = people(isRecord(m.from) ? [m.from] : [], 'from')
  if (from.length === 0) return { kind: 'skipped', reason: 'no_sender' }
  const sent = input.folder === 'sent'
  const when = Date.parse(String((sent ? m.sentDateTime : m.receivedDateTime) ?? m.receivedDateTime ?? m.sentDateTime))
  if (Number.isNaN(when)) return { kind: 'skipped', reason: 'no_date' }

  const fallback = `outlook:${input.connectionId}:${id}`
  const bare = (text(m.internetMessageId) ?? '').replace(/^<|>$/g, '').trim()
  const replyTo = idTokens(header(m.internetMessageHeaders, 'in-reply-to'))
  const refs = idTokens(header(m.internetMessageHeaders, 'references')).reverse()
  const hints = [...new Set([...replyTo, ...refs])].slice(0, MAX_HINTS)

  const body = isRecord(m.body) ? m.body : {}
  const content = typeof body.content === 'string' ? body.content : ''
  const isHtml = typeof body.contentType === 'string' && body.contentType.toLowerCase() === 'html'
  return {
    kind: 'mapped',
    message: {
      provider_message_id: id,
      provider_thread_id: conversationId,
      external_id: bare !== '' ? bare : fallback,
      fallback_external_id: fallback,
      in_reply_to: replyTo[0] ?? null,
      thread_hints: hints,
      occurred_at: new Date(when).toISOString(),
      subject: text(m.subject) ?? null,
      participants: [
        ...from,
        ...people(m.toRecipients, 'to'),
        ...people(m.ccRecipients, 'cc'),
        ...people(m.bccRecipients, 'bcc'),
      ],
      sent_by_connection: sent,
      text: isHtml ? htmlToText(content) : content,
      ...(isHtml ? { html: content } : {}),
      attachments: input.attachments,
      original: { bytes: input.mime, ext: 'eml', content_type: 'message/rfc822' },
    },
  }
}
