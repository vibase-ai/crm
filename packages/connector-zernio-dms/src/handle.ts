// `handle` (CHN213 D15, D16): an event from `ingress` is routed to the connection whose `account_id` is the event's, among this connector's own, and captured as one `whatsapp` message. It keeps to one message's capture: Zernio gives five seconds.
import type { CapturedAttachment, ConnectorHost, ProviderEvent } from '@vibase/connector'
import { attachmentRefs, mapMessage, type ZernioConversationRef } from './map.js'
import { KEY_REJECTED, markStatus } from './read.js'
import { callZernio, fetchAttachment, isRecord, KeyRejectedError, type ZernioJson } from './zernio.js'

const log = (line: string): void => console.log(`[zernio-dms] ${line}`)

/** CHN213 D15 (amended, 1134.15): all of a message's attachments are fetched together under one deadline, inside Zernio's five seconds. */
export const ATTACHMENT_DEADLINE_MS = 3000

type Settled = { got: Awaited<ReturnType<typeof fetchAttachment>> } | { failed: true; rejected?: true }

/**
 * Fetches the attachments concurrently. One that misses the deadline, or that Zernio refuses for good (a 4xx), is left out and counted in one log line; a network error, a 5xx or a 429 inside the deadline throws, so Zernio retries the delivery.
 */
async function attachmentsOf(
  key: string,
  message: ZernioJson,
  deadlineMs = ATTACHMENT_DEADLINE_MS,
): Promise<CapturedAttachment[]> {
  const refs = attachmentRefs(message)
  if (refs.length === 0) return []
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), deadlineMs)
  })
  try {
    const settled = await Promise.all(
      refs.map((ref) =>
        Promise.race([
          fetchAttachment(key, ref.url).then(
            (got): Settled => ({ got }),
            (err): Settled => (err instanceof KeyRejectedError ? { failed: true, rejected: true } : { failed: true }),
          ),
          late,
        ]),
      ),
    )
    // A key Zernio refuses (CHN1126 1126.6): not a delivery to retry, the connection needs the owner.
    if (settled.some((r) => r !== 'late' && 'rejected' in r)) throw new KeyRejectedError()
    const out: CapturedAttachment[] = []
    let left = 0
    refs.forEach((ref, i) => {
      const r = settled[i]!
      if (r === 'late') return void left++
      if ('failed' in r) throw new Error('attachment_fetch_failed')
      if (r.got === null) return void left++
      out.push({
        mime_type: ref.mimeType ?? r.got.mimeType?.split(';')[0]?.trim() ?? 'application/octet-stream',
        bytes: r.got.bytes,
        ...(ref.name === undefined ? {} : { name: ref.name }),
      })
    })
    if (left > 0) log(`${left} attachment(s) were not fetched in time or were refused and were left out`)
    return out
  } finally {
    clearTimeout(timer)
  }
}

/** A message the webhook cut to its ids (`dataTruncated`): read back from the conversation's newest messages. */
async function refetch(key: string, event: ProviderEvent): Promise<ZernioJson | null> {
  const message = event.message as ZernioJson
  const res = await callZernio(
    key,
    'GET',
    `/conversations/${encodeURIComponent(String(event.conversation_id))}/messages`,
    {
      query: { sort: 'sent-desc', limit: '100' },
    },
  )
  if (res.kind === 'response' && res.status === 401) throw new KeyRejectedError()
  if (res.kind !== 'response' || res.status !== 200 || !isRecord(res.body) || !Array.isArray(res.body.data)) return null
  return res.body.data.find((m): m is ZernioJson => isRecord(m) && m.id === message.id) ?? null
}

export async function handle(event: ProviderEvent, host: ConnectorHost): Promise<void> {
  const connection = (await host.connections()).find((c) => c.account_id === event.account_id)
  // An event of another number in the workspace, or of a connection that does not capture: not ours to keep.
  if (connection === undefined || !connection.capabilities.includes('capture') || !connection.address) return
  try {
    await capture(event, host, connection.id, connection.address)
  } catch (err) {
    if (!(err instanceof KeyRejectedError)) throw err
    // The delivery is dropped as for an inactive connection: Zernio's retries would meet the same 401.
    await markStatus(host, connection.id, 'reauth_required', KEY_REJECTED)
    log('Zernio rejected the api_key setting: the connection needs the owner and the delivery was dropped')
  }
}

async function capture(
  event: ProviderEvent,
  host: ConnectorHost,
  connectionId: string,
  ownNumber: string,
): Promise<void> {
  const key = (await host.settings()).api_key ?? ''
  let message = event.message as ZernioJson
  if (event.truncated === true) {
    const full = key === '' ? null : await refetch(key, event)
    if (full === null) {
      log('a message cut short by Zernio could not be read back and was skipped')
      return
    }
    message = full
  }
  const conversation = (isRecord(event.conversation) ? event.conversation : undefined) as
    | ZernioConversationRef
    | undefined
  const input = { message, conversation, metadata: event.metadata, ownNumber }
  // Map first: a message that is skipped makes no media request.
  const first = mapMessage(input)
  if (first.kind === 'skipped') {
    log(`skipped 1 message: ${first.reason}`)
    return
  }
  const mapped = mapMessage({ ...input, attachments: await attachmentsOf(key, message) }) as typeof first
  try {
    await host.capture(connectionId, [mapped.message])
  } catch (err) {
    // A connection that is not active any more: dropped, as an event for no connection is.
    if (isRecord(err) || err instanceof Error) {
      if ((err as { code?: unknown }).code === 'connection_not_active') return
    }
    throw err
  }
}
