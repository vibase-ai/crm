// The connector contract, version 1 (CHN1066 D4). Types only: the host's implementation is core's (CHN1070). Plain data in, plain data out: nothing here names a class
// of core's, so a connector is testable against a fake host.

/** The contract version `defineConnector` writes and the deploy reads. */
export const CONTRACT_VERSION = 1 as const

/** What a connection can do (1066.7, 1066.8). */
export const CAPABILITIES = ['capture', 'send', 'bulk_send', 'delivery_events'] as const
export type Capability = (typeof CAPABILITIES)[number]

/** Core's channel names a connector may carry (`calendar` is a connector channel, not a message channel: [[CHN1101]] D3). `@vibase/api` exports the same list (`CONNECTOR_CHANNELS`); a type-level test there holds the two equal (1066.37). */
export const CONNECTOR_CHANNELS = ['email', 'calendar', 'whatsapp'] as const
export type ConnectorChannel = (typeof CONNECTOR_CHANNELS)[number]
/** The channels a captured message may name: every connector channel but `calendar` ([[CHN213]] D4). */
export type MessageChannel = Exclude<ConnectorChannel, 'calendar'>
/** What a connector's connections are addressed by ([[CHN213]] D5): a mailbox's email address or a phone number. The connection's own identity is of this kind. */
export const ADDRESS_KINDS = ['email', 'phone'] as const
export type AddressKind = (typeof ADDRESS_KINDS)[number]
/** Which addresses of captured messages may get a contact ([[CHN213]] D6): the values of a connection's `contact_creation`. */
export const CONTACT_CREATIONS = ['none', 'sent', 'sent_and_received'] as const
export type ContactCreation = (typeof CONTACT_CREATIONS)[number]

/** A provider event as the provider's `ingress` turns a request into one: plain data. */
export interface ProviderEvent {
  /** The provider's own event type. */
  type?: string
  [key: string]: unknown
}

/** D8: the events a connector receives. No `where` claims every event of the provider; a connector with no `receives` claims none. */
export interface Claim {
  where?: Readonly<Record<string, readonly string[]>>
}

/** One setting of a provider (D17): its name, whether it is a secret and whether it is required. */
export interface SettingDefinition {
  name: string
  secret?: boolean
  required?: boolean
  check?: (value: string) => string | undefined
}

/** What an `ingress` hands the kit: the provider's verified events. */
export interface IngressResult {
  events: readonly ProviderEvent[]
  /**
   * [[CHN211]] D9: the kit answers the request with this instead of its default answer, after it has routed the result's events (a validation handshake carries none). A provider that must answer the request itself (Microsoft Graph's
   * `validationToken` handshake wants `200 text/plain` with the token) sets it; core sends exactly this status, `content-type` and body.
   */
  respond?: { status: number; content_type: string; body: string }
}

/** CHN1070 D18 (1070.8): an `ingress` refuses the request with a `4xx` of its choosing (a failed signature); the kit answers it as `{ error: { code, message } }` and routes nothing. */
export interface IngressRefusal {
  refused: { status: number; code: string; message?: string }
}

export interface ProviderConfig {
  id: string
  settings?: readonly SettingDefinition[]
  /** Verify the request with the provider's settings and turn its body into events. */
  ingress?: (
    request: Request,
    settings: Readonly<Record<string, string>>,
  ) => Promise<IngressResult | IngressRefusal> | IngressResult | IngressRefusal
}

export interface ProviderDeclaration extends ProviderConfig {
  readonly kind: 'vibase.provider'
  readonly version: 1
}

/** One participant of a captured message: `ChannelFacts`' participant (an email address or a phone number, normalised by core). */
export interface CapturedParticipant {
  kind: 'email' | 'phone'
  value: string
  name?: string
  role: 'from' | 'to' | 'cc' | 'bcc'
}

/** An attachment with its bytes (D16: nothing is fetched later). */
export interface CapturedAttachment {
  name?: string
  mime_type: string
  bytes: Uint8Array
  inline?: boolean
  content_id?: string | null
}

/**
 * A message a connector pushes to core's capture (D16, 1070.1): `ChannelFacts`' fields (the channel is the connector's declared one), the body as `text` and optional `html`, attachments with their bytes and the raw
 * original as bytes with its `ext` and `content_type`. Plain data: core stores the body, the original and the attachments in R2 through the pipeline.
 */
export interface CapturedMessage {
  /**
   * The channel the message belongs to ([[CHN213]] D4): optional when the connector carries one message channel (it is that channel), required when it carries more. A channel the connector does not carry, and `calendar`, is
   * refused `invalid_message`.
   */
  channel?: MessageChannel
  /** The provider's own id of the message; a second capture of it on the same connection is `existing`. */
  provider_message_id: string
  provider_thread_id: string
  /** The message's id as Vibase threads by it: an email's `Message-ID`, or the provider's id for a channel with none. */
  external_id: string
  /** An id for this very provider message, used when `external_id` is reused with different content (see `ChannelFacts`). */
  fallback_external_id?: string
  in_reply_to: string | null
  /** At most 20, nearest first. */
  thread_hints: readonly string[]
  /** An ISO instant. */
  occurred_at: string
  subject: string | null
  participants: readonly CapturedParticipant[]
  /** True for a message the connection sent (its sent copy, D21). */
  sent_by_connection: boolean
  text: string
  html?: string
  attachments: readonly CapturedAttachment[]
  original: { bytes: Uint8Array; ext: 'eml' | 'json'; content_type: string }
}

/** [[CHN1101]] D5: one person on a captured calendar event, by address (core normalises it and turns it into an identity, never a contact). */
export interface CapturedCalendarAttendee {
  address: string
  name?: string
  role: 'organizer' | 'attendee'
  response: 'needs_action' | 'accepted' | 'declined' | 'tentative'
}

/**
 * [[CHN1101]] D5: a calendar event a connector pushes to core's capture, the input of Google Calendar's own capture with people by address. `start_at` and `end_at` are ISO instants (for an all-day event, midnight UTC of the first
 * day and of the day after the last); they are required unless `status` is `cancelled`, which core completes from the stored event. At most 200 attendees.
 */
export interface CapturedCalendarEvent {
  /** The provider's id of the meeting in this connection (1 to 1,024 characters). */
  external_id: string
  /** The meeting's iCalendar UID (at most 1,000 characters), which folds the same meeting captured through two connections. */
  ical_uid?: string
  status: 'confirmed' | 'tentative' | 'cancelled'
  start_at?: string
  end_at?: string
  all_day?: boolean
  title?: string | null
  location?: string | null
  /** True for a private meeting: a connection that has not set `capture_private_events` does not take it new. */
  private?: boolean
  booked_at?: string
  attendees: readonly CapturedCalendarAttendee[]
}

/** [[CHN1101]] D4: what `host.captureEvents` answers, plain counts. `skipped` is by reason (`private`, `internal_only`, `no_contact`, `cancelled_unknown`, `id_too_long`, `no_times`, `too_many_participants`). */
export interface CalendarCaptureResult {
  created: number
  updated: number
  unchanged: number
  skipped: Readonly<Record<string, number>>
  failed: number
}

export interface CaptureResult {
  captured: number
  existing: number
  skipped: number
}

/** A connection's status: what `host.setStatus` accepts (D15). */
export type ConnectionStatus = 'active' | 'reauth_required' | 'suspended'

/** [[CHN1152]] D3: what a connector reports of a sync through `host.recordSync`: it worked, or it did not and why (a code, [[CHN1150]]'s reason rule). */
export type SyncOutcome = { ok: true } | { ok: false; code: string }

/** One of the calling connector's live connections, as `host.connections()` lists it. */
export interface HostConnection {
  id: string
  /** [[CHN1124]] D7: the provider's id for the account, as `connect` answered it. */
  account_id: string
  capabilities: readonly Capability[]
  address?: string
  /** [[CHN1126]] 1126.4: the connection's status now (additive in contract 1): a tick skips a `suspended` connection, and a sweep restores `active` only from `reauth_required`. */
  status: ConnectionStatus
}

/** D15: the per-call host object core binds to the calling connector. Types only here. */
export interface ConnectorHost {
  /** At most 25 messages per call; the connection must be this connector's, `active` and hold `capture`. */
  capture(connectionId: string, messages: readonly CapturedMessage[]): Promise<CaptureResult>
  /** [[CHN1101]] D4: at most 25 calendar events per call, captured as Google Calendar's are (admission settings, identities never contacts, the one writer); the connection must be this connector's, `active`, hold `capture`, and the connector must carry `calendar`. */
  captureEvents(connectionId: string, events: readonly CapturedCalendarEvent[]): Promise<CalendarCaptureResult>
  /**
   * Sets the connection's status. The reason is a code (`STATUS_REASON_PATTERN`: a lower-case letter, then lower-case letters, digits and underscores, at most 64 characters; anything else is `invalid_reason`). It is stored with the status change and
   * read back as the connection's `last_error_code`, cleared when the status becomes `active` or the person reconnects ([[CHN1150]], which replaces 1070.3's "logged, never stored"). A call that changes no status writes nothing, its reason included.
   */
  setStatus(connectionId: string, status: ConnectionStatus, reason?: string): Promise<void>
  /**
   * [[CHN1152]] D3: records the outcome of a sync (a history import, a periodic read) on the connection, read back as `last_synced_at` and `last_error_code` on `connections.get` and `connections.list`. `{ ok: true }` sets the success time and
   * clears the error; `{ ok: false, code }` sets the error (a code: `STATUS_REASON_PATTERN`, else `invalid_reason`) and keeps the last success. The connection must be this connector's and live. No event; additive in contract 1.
   */
  recordSync(connectionId: string, outcome: SyncOutcome): Promise<void>
  connections(): Promise<readonly HostConnection[]>
  settings(): Promise<Readonly<Record<string, string>>>
  credentials(connectionId: string): Promise<unknown>
  storeCredential(connectionId: string, credential: unknown): Promise<void>
  /**
   * [[CHN211]] D10: the subset of `providerMessageIds` (at most 100) already captured on this connection (`message_sources`), so a connector skips fetching a message it has: a re-scan or a duplicate notification costs one id list, not a
   * download per message. Read-only; the connection must be this connector's.
   */
  known(connectionId: string, providerMessageIds: readonly string[]): Promise<string[]>
  /**
   * [[CHN211]] D11: the value this connector stored under `name` for the connection (its provider's resume point, such as a delta link), or `null`. Kept on the connection's sync streams as `connector:<connector id>:<name>`: no event, no
   * lease (a connector whose runs may overlap makes them harmless), removed with the connection's purge. `name` is a lower-case letter then lower-case letters, digits and hyphens (at most 40).
   */
  cursor(connectionId: string, name: string): Promise<string | null>
  /** [[CHN211]] D11: stores `value` (1 to 8,192 characters) under `name`, or clears it with `null`. */
  setCursor(connectionId: string, name: string, value: string | null): Promise<void>
  /** The binding of a Workflow this connector declared under `name` (D15, 1072.6); `workflow_unknown` for any other name, `workflow_unavailable` when the binding is missing. */
  workflow(name: string): WorkflowBinding
}

/** The part of a Workflow binding a connector uses (D15): start an instance, or look one up. Plain data in; the instance is Cloudflare's. */
export interface WorkflowBinding {
  create(options?: { id?: string; params?: unknown }): Promise<unknown>
  get(id: string): Promise<unknown>
}

/**
 * A Workflow class a connector brings (D9). The entry exports it under its class name, wrapped by core (1072.2): core constructs it with the Workflow's own `ctx` and `env` and calls `run(event, step, host)` with the host bound to
 * this connector as the third argument. A plain class, because the reader loads the declaration in Node, where `cloudflare:workers` does not exist (1072.10).
 */
export type WorkflowClass = abstract new (
  ...args: never[]
) => { run(event: never, step: never, host: ConnectorHost): unknown }

/** D9 (1072.4): `every_minutes` is an integer from 1 to 1440; `run` is called with the host bound to the connector when the scheduled UTC minute since the epoch divides by it, and only dispatches (invariant 11). */
export interface ConnectorTick {
  every_minutes: number
  run: (host: ConnectorHost) => Promise<void> | void
}

/** What core calls `connect` with (CHN1069 D12): the address and a non-empty subset of the connector's capabilities. */
export interface ConnectInput {
  address: string
  capabilities: readonly [Capability, ...Capability[]]
}

/** `connect`'s answer (1069.4): the account, with a non-empty subset of the requested capabilities; or a refusal core answers as `422` with its code. */
export type ConnectAnswer =
  | { account_id: string; display_name?: string; capabilities: readonly [Capability, ...Capability[]] }
  | { refused: { code: string; message: string } }

/**
 * [[CHN211]] D3: what core calls `authorize` with, to build the provider's consent URL: the redirect URI core serves (`/connectors/<provider>/oauth/callback`), the signed state to carry through the provider, the S256 challenge of the
 * PKCE verifier core derives from the state's nonce, and the non-empty subset of the connector's capabilities the person is connecting.
 */
export interface AuthorizeInput {
  redirect_uri: string
  state: string
  code_challenge: string
  capabilities: readonly [Capability, ...Capability[]]
}

/** `authorize`'s answer ([[CHN211]] D3): the provider's consent URL, or a refusal core answers as `422` with its code. */
export type AuthorizeAnswer = { url: string } | { refused: { code: string; message: string } }

/**
 * [[CHN211]] D3: what core calls `complete` with when the person is back from the provider: the authorization code, the same redirect URI, the PKCE verifier (the challenge's pre-image) and the capabilities asked at `authorize`.
 */
export interface CompleteInput {
  code: string
  redirect_uri: string
  code_verifier: string
  capabilities: readonly [Capability, ...Capability[]]
}

/**
 * `complete`'s answer ([[CHN211]] D3): the account (the provider's stable id for it, its address, a name for people), a non-empty subset of the requested capabilities that the provider granted, and the credential core seals and stores for the
 * connection (any structured-cloneable value; the connector reads it back with `host.credentials`). Or a refusal: core answers the person `connector_failed` and logs the code.
 */
export type CompleteAnswer =
  | {
      account_id: string
      address: string
      display_name?: string
      capabilities: readonly [Capability, ...Capability[]]
      credential: unknown
    }
  | { refused: { code: string; message: string } }

/** CORE69's `OutboundPost`: the authorised content of one send. */
export interface OutboundPost {
  from: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  text: string
  client_ref: string
  provider_thread_id: string | null
  provider_anchor_id: string | null
  anchor_external_id?: string
  in_reply_to?: string
  references?: string[]
}

/** D21: what `send` and `reconcile` are given. */
export interface SendInput {
  connection_id: string
  /** [[CHN1124]] D11: the channel of the send: `email` for an email connector, the thread's channel for a reply on a direct-message thread. */
  channel: MessageChannel
  post: OutboundPost
  client_ref: string
}

/** D21: the rail's `DispatchOutcome`. */
export type SendOutcome =
  | { kind: 'sent'; result: Record<string, unknown> }
  | { kind: 'not_sent'; code: 'retryable'; retryAfterMs?: number; message?: string }
  | {
      kind: 'not_sent'
      code: 'reauth_required' | 'permission_missing' | 'anchor_missing' | 'provider_rejected'
      message?: string
    }
  | { kind: 'unknown'; message?: string }

/** D21: the rail's `ReconcileOutcome`. */
export type ReconcileOutcome =
  | { kind: 'found'; result: Record<string, unknown> }
  | { kind: 'not_found' }
  | { kind: 'unknown' }

/** D19: what `inject` is given: the inbound mail to fabricate, with the reply's anchor resolved by core. */
export interface InjectInput {
  connection_id: string
  from: { address: string; name?: string }
  to: readonly string[]
  cc?: readonly string[]
  subject: string
  text: string
  occurred_at: string
  /** The message this answers: its `external_id` (the RFC `Message-ID`) and thread hints, resolved from a Vibase message id. */
  in_reply_to?: { external_id: string; thread_hints: readonly string[] }
}

/**
 * [[CHN1101]] D6: what `injectCalendarEvent` is given: the full desired event (`CapturedCalendarEvent`'s fields, without the ids core cannot know for a new event) and, for a change, the `external_id` and `ical_uid` of the event this
 * connection already has. A cancellation carries `status: 'cancelled'` and the stored fields.
 */
export type InjectCalendarEventInput = Omit<CapturedCalendarEvent, 'external_id' | 'ical_uid'> & {
  connection_id: string
  external_id?: string
  ical_uid?: string
}

/** [[CHN1124]] D8: the connection `connected` is told about: the one just committed. */
export interface ConnectedConnection {
  id: string
  account_id: string
  /** The connection's own address, normalised: a mailbox's email address or a phone number. */
  address: string
  capabilities: readonly Capability[]
}

/** D22: the connection `disconnected` is told about. */
export interface DisconnectedConnection {
  id: string
  account_id: string
  capabilities: readonly Capability[]
}

/** [[CHN1178]] D3: the connection `sync` is asked to sync. */
export interface SyncConnection {
  id: string
  account_id: string
  capabilities: readonly Capability[]
}

/** D33 (1093): `FormAnswer`, the kit's own declaration of what a normalizer's answers are. A type test in `@vibase/api` holds it equal to core's. */
export interface FormAnswer {
  name: string
  value: string | string[]
}

/** D33: one of D8's data schemes, as a preset's `verify`: expanded into the endpoint's generic columns when an endpoint is created from the preset, so it keeps verifying if the connector is removed. */
export type InboundDataVerify =
  | { scheme: 'hmac'; signature_header: string; signature_encoding: 'hex' | 'base64'; signature_prefix?: string }
  | { scheme: 'hmac_timestamped'; signature_header: string }
  | { scheme: 'standard_webhooks' }

/** D33 (1093.6): what a verify callback is given: the raw body, the request's headers as received (authorization and cookie included: connectors are trusted code) and the endpoint's secrets, the current one then the previous one while it still verifies. */
export interface InboundVerifyInput {
  body: Uint8Array
  headers: Headers
  secrets: readonly [current: string, previous?: string]
}
/** D33: a verify callback. Core gives it one second: a timeout, a throw or `false` is a failed check (`401 invalid_signature`). */
export type InboundVerifyCallback = (input: InboundVerifyInput) => Promise<boolean>

/** D33: where the provider puts its event id, as data: stored on the endpoint, so dedupe at the door runs before any connector code. */
export type InboundEventId = { header: string } | { field: string }

/** D33, D13: what a normalizer reads: a stored delivery as `inbound_webhooks.content` answers it. */
export interface InboundBody {
  content_type: string
  headers: Readonly<Record<string, string>>
  body: string
  json?: unknown
  form?: Readonly<Record<string, string | string[]>>
}

/** D33, D20: what a normalizer answers: the form's name, who submitted and the answers. Each is used only where the capture call did not give it. */
export interface NormalizedSubmission {
  form?: string
  submitter?: { email?: string; phone?: string; name?: string }
  answers: readonly FormAnswer[]
}

/** D33: one integration a connector contributes to inbound endpoints. */
export interface InboundPreset {
  verify: InboundDataVerify | InboundVerifyCallback
  event_id?: InboundEventId
  /** An endpoint of this integration may be created unsigned (`signed: false`, scheme none). */
  unsigned?: boolean
  normalize?: (body: InboundBody) => NormalizedSubmission | Promise<NormalizedSubmission>
}

/** [[CHN1150]] D3: what a `host.setStatus` reason must match: a code, never a message, a provider body or a key. Core's host holds the same pattern (`@vibase/api`'s `STATUS_REASON_PATTERN`; a test pins them equal). */
export const STATUS_REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

/** The name pattern of an integration: `AUTOMATION_NAME_PATTERN`, a lower-case letter then lower-case letters, digits and hyphens, at most 40. */
export const INTEGRATION_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/

type Lower =
  | 'a'
  | 'b'
  | 'c'
  | 'd'
  | 'e'
  | 'f'
  | 'g'
  | 'h'
  | 'i'
  | 'j'
  | 'k'
  | 'l'
  | 'm'
  | 'n'
  | 'o'
  | 'p'
  | 'q'
  | 'r'
  | 's'
  | 't'
  | 'u'
  | 'v'
  | 'w'
  | 'x'
  | 'y'
  | 'z'
type Tail = Lower | '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '-'
type TailOk<S extends string, N extends unknown[] = []> = S extends `${infer H}${infer R}`
  ? H extends Tail
    ? N['length'] extends 39
      ? false
      : TailOk<R, [...N, 0]>
    : false
  : true
/** Type-level `INTEGRATION_NAME_PATTERN`: true for a lower-case letter followed by at most 39 lower-case letters, digits and hyphens. */
export type IsIntegrationName<S extends string> = S extends `${infer H}${infer R}`
  ? H extends Lower
    ? TailOk<R>
    : false
  : false
/** The `inbound` map with every key held to the pattern: a key outside it turns its preset into `never`, so the call site is a type error. A key known only as `string` (a spread declaration) passes here and meets `defineConnector`'s run-time check. */
export type InboundMap<I> = {
  [K in keyof I]: K extends string
    ? string extends K
      ? InboundPreset
      : IsIntegrationName<K> extends true
        ? InboundPreset
        : never
    : never
}

interface ConnectorBase {
  id: string
  provider: ProviderDeclaration
  receives?: Claim
  send?: (input: SendInput, host: ConnectorHost) => Promise<SendOutcome> | SendOutcome
  reconcile?: (input: SendInput, host: ConnectorHost) => Promise<ReconcileOutcome> | ReconcileOutcome
  inject?: (input: InjectInput, host: ConnectorHost) => Promise<void> | void
  /** [[CHN1101]] D6: fabricates a calendar event as its provider would report it; needs the `calendar` channel. */
  injectCalendarEvent?: (input: InjectCalendarEventInput, host: ConnectorHost) => Promise<void> | void
  disconnected?: (connection: DisconnectedConnection, host?: ConnectorHost) => Promise<void> | void
  handle?: (event: ProviderEvent, host: ConnectorHost) => Promise<void> | void
  workflows?: Readonly<Record<string, WorkflowClass>>
  tick?: ConnectorTick
}

/** The part of a connectable connector that does not depend on how it connects. */
export interface ConnectableBase extends ConnectorBase {
  channels: readonly [ConnectorChannel, ...ConnectorChannel[]]
  capabilities: readonly [Capability, ...Capability[]]
  /**
   * [[CHN1124]] D8: called once after a connection of this connector has committed, awaited before `connections.create` (or the OAuth callback) answers. Never on a refusal. A throw is logged by its class name and never undoes the connection (a start of
   * background work belongs here, not in `connect`). [[CHN211]] D7: it also runs after a **reconnect** of a live connection (the person connected the same account again), with the same shape, so a connector can restart what stopped while its grant
   * was invalid; make it idempotent.
   */
  connected?: (connection: ConnectedConnection, host: ConnectorHost) => Promise<void> | void
  /**
   * [[CHN1178]] D3: called by `connections.sync` once the person's request is recorded and committed, with the host bound to this connector: it starts the connector's own run for this one connection and returns (it only dispatches, invariant 11; a run already
   * in progress is the connector's to coalesce). A throw answers `503 sync_unavailable` with the request kept. Declaring it makes the connector's connections syncable on request (`schema.get` `syncable`, Sync now on the accounts page); absent, `connections.sync` answers `409 connection_not_syncable`.
   */
  sync?: (connection: SyncConnection, host: ConnectorHost) => Promise<void> | void
  /** [[CHN213]] D5: the kind of address a connection of this connector has (default `email`); `connections.create` normalises the address by it and makes the own identity of that kind. */
  address_kind?: AddressKind
  /** [[CHN213]] D6: the default `contact_creation` of this connector's connections (default `sent`); the owner changes it with `connections.update`. */
  contact_creation?: ContactCreation
  inbound?: Readonly<Record<string, InboundPreset>>
}

/** A connector that connects an address directly: `connections.create` calls `connect`. */
export interface DirectConnect {
  /** [[CHN1124]] D7: called with the host bound to this connector, as `send` is (its provider's `settings()`, its own `connections()`); a connector that ignores it declares one parameter, as before. */
  connect: (input: ConnectInput, host: ConnectorHost) => Promise<ConnectAnswer> | ConnectAnswer
  authorize?: undefined
  complete?: undefined
}

/**
 * [[CHN211]] D3: a connector that connects through the person's browser at the provider's consent screen: `connections.authorize` calls `authorize` to build the URL, and core's callback calls `complete` with the code. Both or neither;
 * with no `connect`, `connections.create` answers `422 authorize_required`. Both handlers are given the host bound to this connector (its provider's `settings()`).
 */
export interface OAuthConnect {
  connect?: undefined
  authorize: (input: AuthorizeInput, host: ConnectorHost) => Promise<AuthorizeAnswer> | AuthorizeAnswer
  complete: (input: CompleteInput, host: ConnectorHost) => Promise<CompleteAnswer> | CompleteAnswer
}

/** A connector with a connection: `channels` and `capabilities` with `connect` or with `authorize` and `complete` (D33, [[CHN211]] D3), and optionally presets. */
export type ConnectableConfig = ConnectableBase & (DirectConnect | OAuthConnect)

/** A connector that only contributes presets (D33): no channel, capability or `connect`; `connections.create` answers `400 connector_not_connectable` for it. */
export interface PresetConfig extends ConnectorBase {
  channels?: undefined
  capabilities?: undefined
  connect?: undefined
  authorize?: undefined
  complete?: undefined
  connected?: undefined
  sync?: undefined
  address_kind?: undefined
  contact_creation?: undefined
  inbound: Readonly<Record<string, InboundPreset>>
}

/** D33: a connector declares `connect` (with `channels` and `capabilities`) or `inbound`, or both. */
export type ConnectorConfig = ConnectableConfig | PresetConfig

/** What `defineConnector` returns for a connector that connects directly: `connect` is a function. */
export type DirectDeclaration = ConnectableBase &
  DirectConnect & { readonly kind: 'vibase.connector'; readonly version: 1 }
/** What `defineConnector` returns for a connector that connects through the browser: `authorize` and `complete` are functions. */
export type OAuthDeclaration = ConnectableBase &
  OAuthConnect & { readonly kind: 'vibase.connector'; readonly version: 1 }
export type ConnectableDeclaration = DirectDeclaration | OAuthDeclaration
export type PresetDeclaration = PresetConfig & { readonly kind: 'vibase.connector'; readonly version: 1 }
export type ConnectorDeclaration = ConnectableDeclaration | PresetDeclaration

/** What the host's error codes are (1070.12, 1072.8): lower snake case, named, never carrying content. The one union: core's host and the kit's fake host both throw it. */
export type ConnectorHostErrorCode =
  | 'connection_not_found'
  | 'connection_not_owned'
  | 'connection_not_active'
  | 'capability_missing'
  | 'channel_missing'
  | 'too_many_messages'
  | 'too_many_ids'
  | 'invalid_cursor'
  | 'invalid_message'
  | 'invalid_status'
  | 'invalid_reason'
  | 'invalid_credential'
  | 'workflow_unknown'
  | 'workflow_unavailable'
  | 'credentials_key_missing'
  | 'settings_unreadable'
