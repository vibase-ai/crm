// Ingress (CHN213 D15): the one Zernio v2 webhook the owner creates, at `/connectors/zernio/webhooks`, for `message.received` and `message.sent`. The signature is Standard Webhooks over the raw bytes with a five-minute tolerance; the body
// becomes one event `{ type, platform, account_id, conversation_id, message }` (plus the conversation's reference and the event's own metadata, which the mapper reads). Any other event type is accepted and ignored.
import type { IngressRefusal, IngressResult, ProviderEvent } from '@vibase/connector'
import { verifyStandardWebhook } from './signature.js'
import { isRecord } from './zernio.js'

export const HANDLED_EVENTS = ['message.received', 'message.sent'] as const

const refuse = (message: string): IngressRefusal => ({ refused: { status: 401, code: 'invalid_signature', message } })

export async function ingress(
  request: Request,
  settings: Readonly<Record<string, string>>,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<IngressResult | IngressRefusal> {
  const secret = settings.webhook_secret
  if (secret === undefined || secret === '') return refuse('the webhook_secret setting is not set')
  const body = new Uint8Array(await request.arrayBuffer())
  const verdict = await verifyStandardWebhook({
    id: request.headers.get('webhook-id'),
    timestamp: request.headers.get('webhook-timestamp'),
    signature: request.headers.get('webhook-signature'),
    body,
    secret,
    nowSeconds,
  })
  if (!verdict.ok) return refuse('the webhook signature is not valid')
  let envelope: unknown
  try {
    envelope = JSON.parse(new TextDecoder().decode(body))
  } catch {
    // Signed but not JSON: nothing this connector can use, and nothing to retry.
    return { events: [] }
  }
  if (!isRecord(envelope) || !(HANDLED_EVENTS as readonly unknown[]).includes(envelope.type)) return { events: [] }
  const data = isRecord(envelope.data) ? envelope.data : {}
  const object = isRecord(data.object) ? data.object : null
  if (object === null || typeof object.id !== 'string') return { events: [] }
  const conversation = isRecord(data.conversation) ? data.conversation : {}
  const event: ProviderEvent = {
    type: envelope.type as string,
    platform: typeof object.platform === 'string' ? object.platform : '',
    account_id: typeof object.accountId === 'string' ? object.accountId : '',
    conversation_id: typeof object.conversationId === 'string' ? object.conversationId : '',
    message: object,
    conversation,
    metadata: isRecord(data.metadata) ? data.metadata : null,
    truncated: envelope.dataTruncated === true,
  }
  return { events: [event] }
}
