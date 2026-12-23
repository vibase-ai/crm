import type { CapturedAttachment, ConnectorHost } from '@vibase/connector'
import { GraphRequestError, GraphThrottledError } from './errors.js'
import { GraphError, type Graph } from './graph.js'
import { ATTACHMENT_MAX_BYTES, mapMessage, type Folder, type Mapped } from './map.js'
import { retryAfterSeconds } from './microsoft.js'

// [[CHN211]] D16 (amended, CHN1132 review 1): the reads of one message in the order that bounds a page step's memory: the message with its size and no attachment bytes, then (within the size) its attachment list, its MIME and each file
// attachment from its own `/$value`. Every request asks for immutable ids, so the id captured is the one a move between folders keeps.

/** PidTagMessageSize as a single-value extended property id (the proptag form, https://learn.microsoft.com/en-us/graph/api/resources/extended-properties-overview). */
export const MESSAGE_SIZE_PROPERTY = 'Integer 0x0E08'
/** A message over this size is skipped `too_large` before its MIME is read, and the reads of a page hold at most this many bytes at once. */
export const MESSAGE_MAX_BYTES = 32 * 1024 * 1024

/** A mapped message also says how many of its inline file attachments have no `content_id` because the read for it was refused, empty or over the cap (1133.2). */
export type Fetched = { kind: 'gone' } | (Mapped & { contentIdUnread?: number })

/** What the first read of a message gives: its fields (no attachment bytes) and its size, PidTagMessageSize, when Graph reports one. */
export interface Meta {
  message: Record<string, unknown>
  size: number | null
}
export type ReadMeta = { kind: 'gone' } | { kind: 'meta'; meta: Meta }

const SELECT =
  'id,conversationId,internetMessageId,subject,receivedDateTime,sentDateTime,from,toRecipients,ccRecipients,bccRecipients,body,internetMessageHeaders,hasAttachments,isDraft'
/**
 * The attachment list returns the base `attachment` type, whose properties are these: `contentId` and `contentBytes` belong to fileAttachment and are not selectable here (a 400 would wedge every message with attachments). Every file's bytes
 * are read one at a time from its own `/$value`; an inline one's `content_id` comes from one more per-attachment read (`readContentId`, CHN1133).
 */
const ATTACHMENT_SELECT = 'id,name,contentType,size,isInline'
/**
 * CHN1133 (1133.2): an inline file attachment's `contentId` by the one per-attachment read the documentation shows (`GET /me/messages/{id}/attachments/{id}`, example 1 of https://learn.microsoft.com/en-us/graph/api/attachment-get: a `fileAttachment`
 * with `contentId` and `contentBytes`). That answer carries the bytes in base64, so the read is made only for an inline attachment whose listed size is at most this many bytes (a larger one keeps `content_id` null), which the message's
 * reservation already covers (its PidTagMessageSize includes every attachment).
 */
export const CONTENT_ID_READ_MAX_BYTES = 1024 * 1024
export const PREFER_IMMUTABLE = 'IdType="ImmutableId"'
const PREFER_MESSAGE = `${PREFER_IMMUTABLE}, outlook.body-content-type="html"`
const FILE_ATTACHMENT = 'fileattachment'
const SIZE_EXPAND = `singleValueExtendedProperties($filter=id eq '${MESSAGE_SIZE_PROPERTY}')`

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Reads a Graph response that must be a success: a `404` is `null` (gone), `429` and `503` throttle, any other status is an error the step retries. */
async function ok(res: Response): Promise<Response | null> {
  if (res.ok) return res
  if (res.status === 404) return null
  if (res.status === 429 || res.status === 503) throw new GraphThrottledError(retryAfterSeconds(res))
  throw new GraphRequestError(res.status)
}

const sizeOf = (message: Record<string, unknown>): number | null => {
  const list = message.singleValueExtendedProperties
  if (!Array.isArray(list)) return null
  for (const p of list)
    if (isRecord(p) && typeof p.id === 'string' && p.id.toLowerCase() === MESSAGE_SIZE_PROPERTY.toLowerCase()) {
      const n = Number(p.value)
      return Number.isFinite(n) && n >= 0 ? n : null
    }
  return null
}

/** The first read of a message: its fields and its size, with no attachment bytes (they would arrive inline, base64, with every message). */
export async function readMeta(graph: Graph, host: ConnectorHost, connectionId: string, id: string): Promise<ReadMeta> {
  const got = await ok(
    await graph.request(
      host,
      connectionId,
      `/me/messages/${encodeURIComponent(id)}?$select=${SELECT}&$expand=${SIZE_EXPAND}`,
      { headers: { prefer: PREFER_MESSAGE } },
    ),
  )
  if (got === null) return { kind: 'gone' }
  const message: unknown = await got.json()
  if (!isRecord(message)) throw new GraphRequestError(got.status)
  return { kind: 'meta', meta: { message, size: sizeOf(message) } }
}

/** Whether a message is over the size a page step may hold: skipped `too_large` before any of its bytes are read. */
export const tooLarge = (meta: Meta): boolean => meta.size !== null && meta.size > MESSAGE_MAX_BYTES

/** The rest of a message: its file attachments (listed without bytes, each read from its `/$value` in turn) and its MIME. */
export async function readBody(
  graph: Graph,
  host: ConnectorHost,
  connectionId: string,
  folder: Folder,
  id: string,
  meta: Meta,
): Promise<Fetched> {
  const base = `/me/messages/${encodeURIComponent(id)}`
  let listed: unknown[] = []
  if (meta.message.hasAttachments === true) {
    const res = await ok(
      await graph.request(host, connectionId, `${base}/attachments?$select=${ATTACHMENT_SELECT}`, {
        headers: { prefer: PREFER_IMMUTABLE },
      }),
    )
    if (res === null) return { kind: 'gone' }
    const body: unknown = await res.json()
    listed = isRecord(body) && Array.isArray(body.value) ? body.value : []
  }
  const raw = await ok(
    await graph.request(host, connectionId, `${base}/$value`, { headers: { prefer: PREFER_IMMUTABLE } }),
  )
  if (raw === null) return { kind: 'gone' }
  const mime = new Uint8Array(await raw.arrayBuffer())

  const attachments: CapturedAttachment[] = []
  let contentIdUnread = 0
  for (const a of listed) {
    if (!isRecord(a) || typeof a.id !== 'string') continue
    if (typeof a['@odata.type'] !== 'string' || !a['@odata.type'].toLowerCase().endsWith(FILE_ATTACHMENT)) continue
    if (typeof a.size === 'number' && a.size > ATTACHMENT_MAX_BYTES) continue
    const value = await ok(
      await graph.request(host, connectionId, `${base}/attachments/${encodeURIComponent(a.id)}/$value`, {
        headers: { prefer: PREFER_IMMUTABLE },
      }),
    )
    if (value === null) continue
    const bytes = new Uint8Array(await value.arrayBuffer())
    if (bytes.byteLength > ATTACHMENT_MAX_BYTES) continue
    let contentId: string | null = null
    if (a.isInline === true) {
      contentId = await readContentId(graph, host, connectionId, base, a.id, typeof a.size === 'number' ? a.size : 0)
      if (contentId === null) contentIdUnread++
    }
    attachments.push({
      ...(typeof a.name === 'string' && a.name !== '' ? { name: a.name } : {}),
      mime_type: typeof a.contentType === 'string' && a.contentType !== '' ? a.contentType : 'application/octet-stream',
      bytes,
      inline: a.isInline === true,
      content_id: contentId,
    })
  }
  const mapped = mapMessage({ connectionId, folder, message: meta.message, mime, attachments })
  return mapped.kind === 'mapped' ? { ...mapped, contentIdUnread } : mapped
}

/**
 * The content id of one inline file attachment, as Gmail stores a `Content-ID` (no angle brackets), or null. Tolerant: a refusal, a throttle, a failure, an answer with no value or an attachment over the cap leaves it null and never fails the message;
 * only the helper's own verdicts (a dead grant) propagate, as they do for every other read.
 */
async function readContentId(
  graph: Graph,
  host: ConnectorHost,
  connectionId: string,
  base: string,
  attachmentId: string,
  size: number,
): Promise<string | null> {
  if (size > CONTENT_ID_READ_MAX_BYTES) return null
  try {
    const res = await graph.request(host, connectionId, `${base}/attachments/${encodeURIComponent(attachmentId)}`, {
      headers: { prefer: PREFER_IMMUTABLE },
    })
    if (!res.ok) return null
    const body: unknown = await res.json()
    const raw = isRecord(body) && typeof body.contentId === 'string' ? body.contentId.trim() : ''
    const id = raw.replace(/^<|>$/g, '').trim()
    return id === '' ? null : id
  } catch (err) {
    if (err instanceof GraphError) throw err
    return null
  }
}

/** One message in full, without a byte budget (the page step has one: `sync.ts`). */
export async function fetchMessage(
  graph: Graph,
  host: ConnectorHost,
  connectionId: string,
  folder: Folder,
  id: string,
): Promise<Fetched> {
  const first = await readMeta(graph, host, connectionId, id)
  if (first.kind === 'gone') return first
  if (tooLarge(first.meta)) return { kind: 'skipped', reason: 'too_large' }
  return readBody(graph, host, connectionId, folder, id, first.meta)
}
