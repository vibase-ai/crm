// Zernio v2 shapes with invented numbers and text, after CHN212's recorded fields and Zernio's OpenAPI (`MessageReceivedWebhook`, `Message`, `Account`). Every number is in the fictional 555-01xx range.
import { hmac } from '@vibase/connector'
import { keyOf } from './signature.js'

export const OWN_NUMBER = '+14155550100'
export const OTHER_NUMBER = '+14155550142'
export const ACCOUNT_ID = '66a1f0c2a4b9d3e8f1a2b3c4'
export const CONVERSATION_ID = '665f1c2ab4e8a90012cd3404'
export const API_KEY = 'zk_test_never_in_an_outcome_0123456789'
export const WEBHOOK_SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'

export const account = (over: Record<string, unknown> = {}) => ({
  id: ACCOUNT_ID,
  platform: 'whatsapp',
  profileId: '66a1f0c2a4b9d3e8f1a2b3c0',
  platformUserId: '104000000000001:104000000000002',
  username: '+1 415-555-0100',
  displayName: 'Acme Support',
  status: 'connected',
  isActive: true,
  needsReconnection: false,
  ...over,
})

export const message = (over: Record<string, unknown> = {}) => ({
  id: 'wamid.HBgLMTQxNTU1NTAxNDIVAgASGBQzQTAw',
  conversationId: CONVERSATION_ID,
  accountId: ACCOUNT_ID,
  platform: 'whatsapp',
  direction: 'incoming',
  message: 'Hello, is the table for Friday still open?',
  senderId: '14155550142',
  senderName: 'Ana Example',
  senderPhoneNumber: OTHER_NUMBER,
  sentVia: null,
  attachments: [],
  createdAt: '2026-12-01T09:00:05.000Z',
  sentAt: '2026-12-01T09:00:00.000Z',
  ...over,
})

export const outgoing = (over: Record<string, unknown> = {}) =>
  message({
    id: 'wamid.HBgLMTQxNTU1NTAxMDAVAgARGBI5OTk5',
    direction: 'outgoing',
    message: 'Yes, we have room at 7pm.',
    senderId: '104000000000002',
    senderName: 'Acme Support',
    senderPhoneNumber: undefined,
    sentVia: 'api',
    sentAt: '2026-12-01T09:05:00.000Z',
    ...over,
  })

export const conversation = (over: Record<string, unknown> = {}) => ({
  id: CONVERSATION_ID,
  platformConversationId: '14155550142',
  participantId: '14155550142',
  contactId: null,
  ...over,
})

/** A v2 webhook envelope, `message.received` by default. */
export const envelope = (
  over: {
    type?: string
    object?: unknown
    conversation?: unknown
    metadata?: unknown
    extra?: Record<string, unknown>
  } = {},
) => ({
  id: 'evt_3f2b8c1e7d4a4b9e9a610c5d2e8f4a17',
  type: over.type ?? 'message.received',
  apiVersion: 2,
  createdAt: '2026-12-01T09:00:06.000Z',
  data: {
    zernioMessageId: 'm_9a8b7c6d5e4f',
    conversation: over.conversation ?? conversation(),
    attribution: { automationId: null, workflowId: null, executionId: null, broadcastId: null, sequenceId: null },
    ...(over.metadata === undefined ? {} : { metadata: over.metadata }),
    object: over.object ?? message(),
  },
  ...over.extra,
})

/** The signed request Zernio sends: Standard Webhooks headers over the exact body bytes. */
export async function deliver(
  body: string | Uint8Array,
  over: { secret?: string; id?: string; timestamp?: number; signature?: string; omit?: string[] } = {},
): Promise<Request> {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  const id = over.id ?? 'msg_p5jXN8AQM9LWM0D4loKWxJek'
  const ts = String(over.timestamp ?? Math.floor(Date.now() / 1000))
  const prefix = new TextEncoder().encode(`${id}.${ts}.`)
  const signed = new Uint8Array(prefix.length + bytes.length)
  signed.set(prefix)
  signed.set(bytes, prefix.length)
  const signature =
    over.signature ?? `v1,${await hmac('SHA-256', keyOf(over.secret ?? WEBHOOK_SECRET), signed, 'base64')}`
  const headers = new Headers({
    'content-type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': ts,
    'webhook-signature': signature,
  })
  for (const h of over.omit ?? []) headers.delete(h)
  return new Request('https://vibase.test/connectors/zernio/webhooks', {
    method: 'POST',
    headers,
    body: bytes as BodyInit,
  })
}
