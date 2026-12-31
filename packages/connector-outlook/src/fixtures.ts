import { MESSAGE_SIZE_PROPERTY } from './read.js'

// Microsoft's documented shapes, as the fake Microsoft (`fake-microsoft.ts`) answers them. Written from the published references (fetched 2026-12-22), never from memory:
//   the v2.0 authorization-code and refresh-token flows, the token response and the token error body (`error`, `error_description`, `error_codes`, `timestamp`, `trace_id`, `correlation_id`):
//     https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow
//   GET /me (a user's default properties: `id`, `displayName`, `mail`, `userPrincipalName`; `mail` may be null for an account with no mailbox address):
//     https://learn.microsoft.com/en-us/graph/api/user-get
//   Graph's error body, a single `error` object with `code`, `message` and an optional `innerError`:
//     https://learn.microsoft.com/en-us/graph/errors
// The token endpoint's documented error codes used here: `invalid_grant` (code or refresh token invalid or expired), `invalid_client`, `interaction_required` (non-standard on /token: another step or consent is needed).
// The documentation's sample shows `scope` percent-encoded and space-separated scopes are the OAuth standard: the connector reads either (planner decision 2).

export interface TokenSuccess {
  token_type: 'Bearer'
  scope: string
  expires_in: number
  ext_expires_in: number
  access_token: string
  refresh_token: string
}

export const tokenSuccess = (p: {
  access: string
  refresh: string
  scope: string
  expiresIn?: number
}): TokenSuccess => ({
  token_type: 'Bearer',
  scope: p.scope,
  expires_in: p.expiresIn ?? 3599,
  ext_expires_in: p.expiresIn ?? 3599,
  access_token: p.access,
  refresh_token: p.refresh,
})

export interface TokenError {
  error: string
  error_description: string
  error_codes: number[]
  timestamp: string
  trace_id: string
  correlation_id: string
  suberror?: string
}

const AADSTS: Record<string, number> = {
  invalid_grant: 70000,
  invalid_client: 7000215,
  interaction_required: 50076,
  invalid_request: 900144,
}
export const tokenError = (error: string, suberror?: string): TokenError => ({
  error,
  error_description: `AADSTS${AADSTS[error] ?? 70000}: the request failed.\r\nTrace ID: 0000aaaa-11bb-cccc-dd22-eeeeee333333\r\nCorrelation ID: aaaa0000-bb11-2222-33cc-444444dddddd\r\nTimestamp: 2026-12-22 02:02:12Z`,
  error_codes: [AADSTS[error] ?? 70000],
  timestamp: '2026-12-22 02:02:12Z',
  trace_id: '0000aaaa-11bb-cccc-dd22-eeeeee333333',
  correlation_id: 'aaaa0000-bb11-2222-33cc-444444dddddd',
  ...(suberror ? { suberror } : {}),
})

export interface MeBody {
  '@odata.context'?: string
  id: string
  displayName: string | null
  mail: string | null
  userPrincipalName: string
  proxyAddresses?: string[]
}
export const meBody = (a: {
  id: string
  mail: string | null
  userPrincipalName: string
  displayName?: string
  proxyAddresses?: string[]
}): MeBody => ({
  '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#users/$entity',
  id: a.id,
  displayName: a.displayName ?? null,
  mail: a.mail,
  userPrincipalName: a.userPrincipalName,
  ...(a.proxyAddresses ? { proxyAddresses: a.proxyAddresses } : {}),
})

export const graphError = (code: string, message = 'The request failed.') => ({
  error: {
    code,
    message,
    innerError: { 'request-id': 'aaaa0000-bb11-2222-33cc-444444dddddd', date: '2026-12-22T02:02:12' },
  },
})

// CHN1132: the mail shapes (fetched 2026-12-22), as `fake-mailbox.ts` answers them:
//   message delta (`GET /me/mailFolders/{id}/messages/delta`: `changeType`, `$filter=receivedDateTime ge|gt`, `$select`, `Prefer: odata.maxpagesize`, `@odata.nextLink` with a `$skiptoken`, `@odata.deltaLink` with a `$deltatoken`, `@removed` entries):
//     https://learn.microsoft.com/en-us/graph/api/message-delta
//   change notifications by webhook (`validationToken` answered `200 text/plain` within 10 seconds, the `value` array of notifications with `subscriptionId`, `clientState`, `changeType`, `resource`, `resourceData`; a 2xx within 3 seconds; `201`
//   on create, `409` for a duplicate `changeType` and `resource`; `PATCH` renews, `DELETE` answers `204`):
//     https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks
//     https://learn.microsoft.com/en-us/graph/api/subscription-post-subscriptions
//   lifecycle notifications (`lifecycleEvent`: `reauthorizationRequired`, `subscriptionRemoved`, `missed`): https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events
//   the `message` resource (`id`, `conversationId`, `internetMessageId`, `internetMessageHeaders`, `receivedDateTime`, `sentDateTime`, `body`, `from`, `toRecipients`, `ccRecipients`, `bccRecipients`, `hasAttachments`, `isDraft`) and its
//   `fileAttachment` (`contentBytes`, `isInline`, `contentId`), `itemAttachment` and `referenceAttachment`: https://learn.microsoft.com/en-us/graph/api/resources/message and https://learn.microsoft.com/en-us/graph/api/resources/fileattachment
//   a message's attachments listed without their bytes (`GET /me/messages/{id}/attachments`, which supports the OData query parameters, so `$select` leaves `contentBytes` out) and the extended property read with
//   `$expand=singleValueExtendedProperties($filter=id eq 'Integer 0x0E08')`, answered as `singleValueExtendedProperties: [{ id, value }]`:
//     https://learn.microsoft.com/en-us/graph/api/message-list-attachments and https://learn.microsoft.com/en-us/graph/api/singlevaluelegacyextendedproperty-get
//   CHN1133, send: `POST /me/messages` (a draft, 201) https://learn.microsoft.com/en-us/graph/api/user-post-messages, `POST /me/messages/{id}/createReply` (201, a draft replying to the sender) https://learn.microsoft.com/en-us/graph/api/message-createreply,
//   `PATCH /me/messages/{id}` (200; subject, body and the recipients only while `isDraft`; `singleValueExtendedProperties` updatable on a draft) https://learn.microsoft.com/en-us/graph/api/message-update, `POST /me/messages/{id}/send` (202, no body, the
//   message saved in Sent Items) https://learn.microsoft.com/en-us/graph/api/message-send, a single-value extended property created in a new message or by `PATCH` (`{ id: "String {guid} Name x", value }`) and found by
//   `GET /me/messages?$filter=singleValueExtendedProperties/Any(ep: ep/id eq '<id>' and ep/value eq '<value>')`, applied to every message of the mailbox, the `Name` case-sensitive and the value case-insensitive:
//     https://learn.microsoft.com/en-us/graph/api/singlevaluelegacyextendedproperty-post-singlevalueextendedproperties and https://learn.microsoft.com/en-us/graph/api/singlevaluelegacyextendedproperty-get
//   one attachment (`GET /me/messages/{id}/attachments/{id}`: a `fileAttachment` with `contentId` and `contentBytes`, the documented example 1): https://learn.microsoft.com/en-us/graph/api/attachment-get
//   `Prefer: IdType="ImmutableId"`: https://learn.microsoft.com/en-us/graph/outlook-immutable-id; throttling (`429` with `Retry-After` seconds): https://learn.microsoft.com/en-us/graph/throttling

export interface FakeAddress {
  name?: string
  address: string
}
export interface FakeFileAttachment {
  id: string
  name: string
  contentType: string
  bytes: Uint8Array
  isInline?: boolean
  contentId?: string
  /** The answer to `$expand=attachments` leaves `contentBytes` out (large files): the bytes are read from `/attachments/{id}/$value`. */
  omitBytes?: boolean
  /** The size Graph reports (defaults to the bytes' length). */
  size?: number
  /** Graph reports no PidTagMessageSize for this message (the extended property comes back empty). */
  noSize?: boolean
}
export interface FakeOtherAttachment {
  kind: 'item' | 'reference'
  id: string
  name: string
}
export interface FakeMessage {
  /** The immutable id. */
  id: string
  conversationId: string
  /** With brackets, as Graph has it; null for a message with none. */
  internetMessageId: string | null
  subject: string | null
  receivedDateTime: string
  sentDateTime: string
  from: FakeAddress | null
  to?: FakeAddress[]
  cc?: FakeAddress[]
  bcc?: FakeAddress[]
  body?: { contentType: 'html' | 'text'; content: string }
  headers?: Array<{ name: string; value: string }>
  attachments?: Array<FakeFileAttachment | FakeOtherAttachment>
  isDraft?: boolean
  /** Single-value extended properties as `{ id: value }` (the id in Graph's `String {guid} Name x` form), set by a create or a `PATCH` and found by `$filter` (CHN1133). */
  props?: Record<string, string>
  /** The MIME `/$value` answers. */
  mime?: string
  /** PidTagMessageSize (`Integer 0x0E08`) as Graph reports it; defaults to the MIME's and the attachments' bytes. A test declares a large size without allocating it. */
  size?: number
  /** Graph reports no PidTagMessageSize for this message (the extended property comes back empty). */
  noSize?: boolean
}

export { MESSAGE_SIZE_PROPERTY }

const recipient = (a: FakeAddress) => ({ emailAddress: { name: a.name ?? '', address: a.address } })
const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes))

/** The size Graph reports for a message (PidTagMessageSize): the declared one, else the MIME's and the attachments' bytes. */
export const messageSize = (m: FakeMessage): number =>
  m.size ??
  new TextEncoder().encode(m.mime ?? '').byteLength +
    (m.attachments ?? []).reduce((n, a) => n + ('bytes' in a ? (a.size ?? a.bytes.byteLength) : 0), 0)

/**
 * A message's attachments as `GET /me/messages/{id}/attachments` answers them: every field, `contentBytes` included, unless `select` names the fields wanted (`$select`), in which case `contentBytes` comes only if it is selected. `@odata.type`
 * and `id` always come.
 */
export function graphAttachments(m: FakeMessage, select?: readonly string[]): Array<Record<string, unknown>> {
  return (m.attachments ?? []).map((a) => {
    const full: Record<string, unknown> = !('bytes' in a)
      ? {
          '@odata.type': `#microsoft.graph.${a.kind === 'item' ? 'itemAttachment' : 'referenceAttachment'}`,
          id: a.id,
          name: a.name,
        }
      : {
          '@odata.type': '#microsoft.graph.fileAttachment',
          id: a.id,
          name: a.name,
          contentType: a.contentType,
          size: a.size ?? a.bytes.byteLength,
          isInline: a.isInline ?? false,
          contentId: a.contentId ?? null,
          ...(a.omitBytes ? {} : { contentBytes: b64(a.bytes) }),
        }
    if (select === undefined) return full
    return Object.fromEntries(
      Object.entries(full).filter(([k]) => k === '@odata.type' || k === 'id' || select.includes(k)),
    )
  })
}

/** A message as `GET /me/messages/{id}` answers it: with its attachments (bytes included) when `$expand=attachments` was asked, and the size property when it was expanded. */
export function graphMessage(
  m: FakeMessage,
  expand: boolean | { attachments?: boolean; size?: boolean },
): Record<string, unknown> {
  const o = typeof expand === 'boolean' ? { attachments: expand, size: false } : expand
  const attachments = m.attachments ?? []
  const out: Record<string, unknown> = {
    '@odata.context': "https://graph.microsoft.com/v1.0/$metadata#users('u')/messages/$entity",
    id: m.id,
    conversationId: m.conversationId,
    internetMessageId: m.internetMessageId,
    subject: m.subject,
    receivedDateTime: m.receivedDateTime,
    sentDateTime: m.sentDateTime,
    hasAttachments: attachments.length > 0,
    isDraft: m.isDraft ?? false,
    body: m.body ?? { contentType: 'text', content: '' },
    from: m.from ? recipient(m.from) : null,
    toRecipients: (m.to ?? []).map(recipient),
    ccRecipients: (m.cc ?? []).map(recipient),
    bccRecipients: (m.bcc ?? []).map(recipient),
    internetMessageHeaders: m.headers ?? [],
  }
  if (o.attachments) out.attachments = graphAttachments(m)
  if (o.size)
    out.singleValueExtendedProperties = m.noSize ? [] : [{ id: MESSAGE_SIZE_PROPERTY, value: String(messageSize(m)) }]
  return out
}

export interface FakeSubscription {
  id: string
  resource: string
  changeType: string
  notificationUrl: string
  lifecycleNotificationUrl?: string
  clientState?: string
  expirationDateTime: string
}
export const subscriptionBody = (s: FakeSubscription) => ({
  '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#subscriptions/$entity',
  applicationId: '24d3b144-21ae-4080-943f-7067b395b913',
  creatorId: '8ee44408-0679-472c-bc2a-692812af3437',
  notificationContentType: 'application/json',
  latestSupportedTlsVersion: 'v1_2',
  ...s,
})

/** One change notification as Graph posts it (inside `{ value: [...] }`). */
export function notificationItem(o: {
  subscriptionId: string
  clientState: string
  messageId?: string
  lifecycleEvent?: 'reauthorizationRequired' | 'subscriptionRemoved' | 'missed'
}): Record<string, unknown> {
  return {
    id: 'lsgTZMr9KwAAA',
    subscriptionId: o.subscriptionId,
    subscriptionExpirationDateTime: '2026-12-29T22:11:09.952Z',
    clientState: o.clientState,
    ...(o.lifecycleEvent
      ? { lifecycleEvent: o.lifecycleEvent }
      : {
          changeType: 'created',
          resource: `users/u@t/messages/${o.messageId ?? 'M1'}`,
          resourceData: { '@odata.type': '#Microsoft.Graph.Message', id: o.messageId ?? 'M1' },
        }),
    tenantId: '84bd8158-6d4d-4958-8b9f-9d6445542f95',
  }
}
