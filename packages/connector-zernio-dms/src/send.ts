// `send` and `reconcile` (CHN213 D17): a reply goes to the conversation through `POST /v2/messages` with the rail's `client_ref` as the idempotency key; its sent copy is captured at once, so the `message.sent` webhook for it finds it existing.
// `reconcile` lists the conversation's newest messages and answers `found` or `unknown`: Zernio says an empty list is inconclusive, so it never answers `not_found`.
import type { ConnectorHost, ReconcileOutcome, SendInput, SendOutcome } from '@vibase/connector'
import { mapMessage } from './map.js'
import { KEY_REJECTED, markStatus } from './read.js'
import { callZernio, errorCodeOf, isRecord } from './zernio.js'

const log = (what: string, err: unknown): void =>
  console.error(`[zernio-dms] ${what} failed (${err instanceof Error ? err.name : 'error'})`)

/** 4xx answers that leave the send in doubt, not refused: the same key is still in flight at Zernio (409), or the request itself timed out (408). */
const AMBIGUOUS_CODES = new Set(['idempotency_conflict', 'idempotency_key_reused'])

export async function send(input: SendInput, host: ConnectorHost): Promise<SendOutcome> {
  const { post } = input
  const key = (await host.settings()).api_key
  if (key === undefined || key === '')
    return { kind: 'not_sent', code: 'reauth_required', message: 'the Zernio api_key setting is not set' }
  if (post.provider_thread_id === null || post.provider_thread_id === '')
    return { kind: 'not_sent', code: 'provider_rejected', message: 'the reply has no Zernio conversation to go to' }
  const res = await callZernio(key, 'POST', '/messages', {
    json: { conversationId: post.provider_thread_id, message: post.text },
    headers: { 'idempotency-key': input.client_ref },
  })
  // No answer, or a timeout: the message may have gone.
  if (res.kind === 'network') return { kind: 'unknown', message: 'Zernio did not answer' }
  const { status, body } = res
  if (status === 200 || status === 201) {
    const messageId =
      isRecord(body) && typeof body.messageId === 'string' && body.messageId !== '' ? body.messageId : null
    if (messageId === null) return { kind: 'unknown', message: 'Zernio accepted the send but named no message' }
    await captureSentCopy(input, host, messageId)
    return { kind: 'sent', result: { provider_message_id: messageId, conversation_id: post.provider_thread_id } }
  }
  const code = errorCodeOf(body)
  if (status === 401) {
    // CHN1126 1126.6: besides the outcome the rail acts on, the connection shows the owner it needs the key fixed.
    await markStatus(host, input.connection_id, 'reauth_required', KEY_REJECTED).catch(() => null)
    return { kind: 'not_sent', code: 'reauth_required', message: 'Zernio rejected the api_key setting' }
  }
  if (status === 402) return { kind: 'not_sent', code: 'provider_rejected', message: 'Zernio needs billing to send' }
  if (status === 429 || status === 503)
    return {
      kind: 'not_sent',
      code: 'retryable',
      ...(res.retryAfterMs === undefined ? {} : { retryAfterMs: res.retryAfterMs }),
      message: `Zernio answered ${status}`,
    }
  if (status >= 500 || status === 408) return { kind: 'unknown', message: `Zernio answered ${status}` }
  if (code !== undefined && AMBIGUOUS_CODES.has(code))
    return { kind: 'unknown', message: `Zernio answered ${code}: the first send may be in flight` }
  // template_required, recipient_opted_out, whatsapp_account_restricted and every other refusal: Zernio did not send it.
  return {
    kind: 'not_sent',
    code: 'provider_rejected',
    message: code === undefined ? `Zernio refused the send (${status})` : `Zernio refused the send: ${code}`,
  }
}

/** The sent copy, so the thread shows the reply at once and the `message.sent` webhook finds it. A failure here never undoes a send that happened: the webhook captures it later. */
async function captureSentCopy(input: SendInput, host: ConnectorHost, messageId: string): Promise<void> {
  const { post } = input
  const counterpart = post.to[0]
  if (counterpart === undefined) return
  const mapped = mapMessage({
    message: {
      id: messageId,
      conversationId: post.provider_thread_id,
      direction: 'outgoing',
      message: post.text,
      sentAt: new Date().toISOString(),
    },
    conversation: { id: post.provider_thread_id ?? '', participantId: counterpart },
    ownNumber: post.from,
  })
  if (mapped.kind !== 'message') return
  try {
    await host.capture(input.connection_id, [mapped.message])
  } catch (err) {
    log('the sent copy capture', err)
  }
}

/** The creation instant inside a UUIDv7 `client_ref` (`<uuid>@domain`): the rail made the execution before any attempt, so a message sent from then on can be this send's. */
export function attemptOf(clientRef: string): number | null {
  const m = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}(?:@|$)/i.exec(clientRef)
  if (m === null) return null
  return Number.parseInt(m[1]! + m[2]!, 16)
}

export async function reconcile(input: SendInput, host: ConnectorHost): Promise<ReconcileOutcome> {
  const key = (await host.settings()).api_key
  const { post } = input
  const since = attemptOf(input.client_ref)
  if (key === undefined || key === '' || !post.provider_thread_id || since === null) return { kind: 'unknown' }
  const res = await callZernio(key, 'GET', `/conversations/${encodeURIComponent(post.provider_thread_id)}/messages`, {
    query: { sort: 'sent-desc', limit: '20' },
  })
  if (res.kind !== 'response' || res.status !== 200 || !isRecord(res.body) || !Array.isArray(res.body.data))
    return { kind: 'unknown' }
  for (const m of res.body.data) {
    if (!isRecord(m) || m.direction !== 'outgoing' || m.message !== post.text || typeof m.id !== 'string') continue
    const at = Date.parse(String(m.sentAt ?? m.createdAt))
    if (Number.isNaN(at) || at < since) continue
    return { kind: 'found', result: { provider_message_id: m.id, conversation_id: post.provider_thread_id } }
  }
  return { kind: 'unknown' }
}
