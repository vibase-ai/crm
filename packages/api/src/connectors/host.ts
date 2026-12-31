// The host ([[CHN1070]] D15, D16): the plain object core builds per call and binds to the calling connector. A connector reaches core only through it: it captures pushed messages through the existing pipeline, sets a
// connection's status, lists its own connections and reads its provider's settings and its connections' credentials through ports composition builds. Every method acts only on this connector's live connections and refuses
// any other by name, with no write and no event. The scoping is for correctness and tests, not a security boundary: a connector is as trusted as core (1066.10).
//
// Nothing here names the control binding or the sealing key: the settings and credential ports are handed in (`ConnectorHostPorts`), built by the composition from the control store.
import { sql, type SqlBool } from 'kysely'
import type { CalendarCaptureResult, ConnectorHostErrorCode } from '@vibase/connector'
import { z } from 'zod'
import {
  UnitDriftError,
  assertStep,
  defineOperation,
  execute,
  readMaybe,
  readSet,
  step,
  ts,
  unit,
  type EventReceipt,
  type Row,
  type StorageBinding,
  type StorageIdentity,
} from '@vibase/storage'
import { captureCalendarEntries } from '../channels/gcal/capture.js'
import { mapCapturedEvent, type MappedEvent } from '../channels/gcal/mapper.js'
import type { ChannelMessage, ChannelName, ChannelPort } from '../channels/port.js'
import { sourced } from '../channels/gmail/sync.js'
import { htmlToMdast, textToMdast } from '../channels/gmail/mapper.js'
import { toPlainText } from '../channels/markdown.js'
import { captureFilter } from '../connections/capture-filter.js'
import { captureSettingsRead, type CaptureSettings } from '../connections/capture-settings.js'
import { captureMessages, type PipelineContext } from '../messaging/pipeline.js'
import type { BuiltIns } from '../resources/built-ins.js'
import type { StreamPrimitives } from '../messaging/streams.js'
import type { ObjectStore } from '../objects/store.js'
import { eventStatement } from '../outbox.js'
import { connections } from '../resources/connections.js'
import { ScopeSet } from '../scopes.js'
import { MAIL_STREAM } from '../sync/streams.js'
import { STATUS_REASON_PATTERN } from '../vocabularies.js'
import { afterOf, selectRecord, toRecord } from '../storage/crud.js'
import type { PreparedEnv } from '../storage/definition.js'

/** What the host's error codes are (1070.12): the kit's one union, so the fake host an author tests against and this host cannot drift at compile time (1072.8). */
export type { ConnectorHostErrorCode }

/** A refusal by the host. `message` names the rule, never a message's content or a credential. */
export class ConnectorHostError extends Error {
  override name = 'ConnectorHostError'
  constructor(
    readonly code: ConnectorHostErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** D17 (1070.6): what the host needs of the control plane, built by the composition from the control store. */
export interface ConnectorHostPorts {
  /** The values stored under a provider id, secrets unsealed; `{}` when none is set. */
  settings(providerId: string): Promise<Record<string, string>>
  /** The connection's newest credential, unsealed; null when it has none. */
  credential(connectionId: string): Promise<unknown | null>
  /** Seals and stores a credential for the connection, replacing the earlier ones; attributed to `createdBy` (the connection's owner). No event. */
  storeCredential(connectionId: string, createdBy: string, credential: unknown): Promise<void>
}

export interface ConnectorHostDeps {
  binding: StorageBinding
  organizationId: string
  objects: ObjectStore
  streams: StreamPrimitives
  clock: () => Date
  newId: () => string
  randomBytes: (n: number) => Uint8Array
  attachmentMaxBytes?: number
  builtIns?: BuiltIns
  ports: ConnectorHostPorts
  /** [[CHN1072]] 1072.6: the env's Workflow binding of one connector's declared key (`connectorWorkflowBinding`), read by the composition; absent or undefined when the env has none. */
  workflowBinding?: (connectorId: string, key: string) => unknown
}

/** The part of an installed connector the host is bound to. */
export interface HostBinding {
  readonly id: string
  readonly provider: { readonly id: string }
  /** The Workflow classes the connector declares, by key: only the keys are read here. */
  readonly workflows?: Readonly<Record<string, unknown>>
  /** The channels the connector carries ([[CHN1101]] D4): `captureEvents` refuses `channel_missing` unless `calendar` is one. */
  readonly channels?: readonly string[] | undefined
}

/** [[CHN1072]] D9 (1072.3): the env binding of a connector's Workflow, `CONNECTOR_<ID>_<KEY>` upper-cased with `-` as `_`. The generated config names it; the host reads it. */
export const connectorWorkflowBinding = (connectorId: string, key: string): string =>
  `CONNECTOR_${connectorId}_${key}`.toUpperCase().replaceAll('-', '_')

/** The host's methods, structurally the kit's `ConnectorHost` (this package's only use of `@vibase/connector` is the type-only import of the error-code union; a type test holds the two assignable). */
export interface ConnectorHostApi {
  capture(
    connectionId: string,
    messages: readonly unknown[],
  ): Promise<{ captured: number; existing: number; skipped: number }>
  /** [[CHN1101]] D4: the events of a calendar connector, through the capture Google Calendar's run uses. */
  captureEvents(connectionId: string, events: readonly unknown[]): Promise<CalendarCaptureResult>
  setStatus(connectionId: string, status: string, reason?: string): Promise<void>
  /** [[CHN1152]] D3: a sync's outcome on the connection's `mail` stream row. */
  recordSync(connectionId: string, outcome: { ok: true } | { ok: false; code: string }): Promise<void>
  connections(): Promise<
    Array<{ id: string; account_id: string; capabilities: string[]; address?: string; status: string }>
  >
  settings(): Promise<Record<string, string>>
  credentials(connectionId: string): Promise<unknown>
  storeCredential(connectionId: string, credential: unknown): Promise<void>
  /** [[CHN211]] D10: the subset of the ids (at most 100) already in `message_sources` for this connection. */
  known(connectionId: string, providerMessageIds: readonly string[]): Promise<string[]>
  /** [[CHN211]] D11: a connector's resume point on the stream `connector:<connector id>:<name>`. */
  cursor(connectionId: string, name: string): Promise<string | null>
  setCursor(connectionId: string, name: string, value: string | null): Promise<void>
  workflow(name: string): {
    create(options?: { id?: string; params?: unknown }): Promise<unknown>
    get(id: string): Promise<unknown>
  }
}

/** D16: at most this many messages per call. */
export const CAPTURE_MAX_MESSAGES = 25
/** [[CHN211]] D10, D11: at most this many ids per `known` call; the bounds of a cursor value and the shape of its name (the kit's `INTEGRATION_NAME_PATTERN`, which this package does not import at run time). */
export const KNOWN_MAX_IDS = 100
const CURSOR_MAX_LENGTH = 8192
const CURSOR_NAME = /^[a-z][a-z0-9-]{0,39}$/
const STATUSES = ['active', 'reauth_required', 'suspended'] as const

interface ConnectionRow {
  id: string
  account_id: string
  provider: string
  connector: string | null
  capabilities: string[] | null
  status: string
  deleted_at: string | null
  owner_id: string
  address: string
  address_kind: string
}

const bytes = z.instanceof(Uint8Array)
// a message participant is an address or a number: the two kinds a channel message carries, a subset of IDENTITY_KINDS
const PARTICIPANT_KINDS = ['email', 'phone'] as const
const participant = z.strictObject({
  kind: z.enum(PARTICIPANT_KINDS),
  value: z.string().min(1),
  name: z.string().optional(),
  role: z.enum(['from', 'to', 'cc', 'bcc']),
})
const captured = z.strictObject({
  // [[CHN213]] D4: checked against the connector's message channels below, with the invalid_message code
  channel: z.string().optional(),
  provider_message_id: z.string().min(1).max(1024),
  provider_thread_id: z.string().min(1).max(1024),
  external_id: z.string().min(1).max(1024),
  fallback_external_id: z.string().min(1).max(1024).optional(),
  in_reply_to: z.string().min(1).nullable(),
  thread_hints: z.array(z.string().min(1)).max(20),
  occurred_at: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T/)
    .refine((v) => !Number.isNaN(Date.parse(v))),
  subject: z.string().nullable(),
  participants: z
    .array(participant)
    .min(1)
    .refine((ps) => ps.some((p) => p.role === 'from')),
  sent_by_connection: z.boolean(),
  text: z.string(),
  html: z.string().optional(),
  attachments: z.array(
    z.strictObject({
      name: z.string().optional(),
      mime_type: z.string().min(1),
      bytes,
      inline: z.boolean().optional(),
      content_id: z.string().nullable().optional(),
    }),
  ),
  original: z.strictObject({ bytes, ext: z.enum(['eml', 'json']), content_type: z.string().min(1) }),
})
type Captured = z.infer<typeof captured>

/** [[CHN1101]] D5: the kit's `CapturedCalendarEvent`: times are required unless the event is cancelled, and a cancelled one needs nothing but its id (core completes it from the stored event). */
const instant = z
  .string()
  .refine((v) => /^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v)), 'an ISO instant')
const calendarEvent = z
  .strictObject({
    // no maximum on the ids: the mapper skips an id or UID over the bounds with Google's reasons
    external_id: z.string().min(1),
    ical_uid: z.string().min(1).optional(),
    status: z.enum(['confirmed', 'tentative', 'cancelled']),
    start_at: instant.optional(),
    end_at: instant.optional(),
    all_day: z.boolean().optional(),
    title: z.string().nullable().optional(),
    location: z.string().nullable().optional(),
    private: z.boolean().optional(),
    booked_at: instant.optional(),
    attendees: z.array(
      z.strictObject({
        address: z.string().min(1),
        name: z.string().optional(),
        role: z.enum(['organizer', 'attendee']),
        response: z.enum(['needs_action', 'accepted', 'declined', 'tentative']),
      }),
    ),
  })
  .refine((e) => e.status === 'cancelled' || (e.start_at !== undefined && e.end_at !== undefined), {
    path: ['start_at'],
    message: 'times are required unless the event is cancelled',
  })

const attachmentType = (mime: string): 'image' | 'video' | 'audio' | 'file' => {
  const m = mime.toLowerCase()
  return m.startsWith('image/') ? 'image' : m.startsWith('video/') ? 'video' : m.startsWith('audio/') ? 'audio' : 'file'
}

/** The in-memory port over the messages of one call (D16): `readMessage` answers the passed message, `fetchAttachment` its passed bytes. */
function memoryPort(connectionId: string, channel: ChannelName, messages: readonly Captured[]): ChannelPort {
  const byId = new Map(messages.map((m) => [m.provider_message_id, m]))
  const channelMessage = (m: Captured): ChannelMessage => {
    const formatted = { type: 'root' as const, children: (m.html ? htmlToMdast(m.html) : textToMdast(m.text)) as never }
    const occurred = new Date(m.occurred_at)
    return {
      message: {
        id: `${connectionId}:${m.provider_message_id}`,
        threadId: `${connectionId}:${m.provider_thread_id}`,
        text: toPlainText(formatted),
        formatted,
        metadata: { dateSent: occurred, edited: false },
        attachments: m.attachments.map((a, i) => ({
          type: attachmentType(a.mime_type),
          ...(a.name ? { name: a.name } : {}),
          mimeType: a.mime_type,
          size: a.bytes.length,
          fetchMetadata: { message: m.provider_message_id, index: String(i) },
        })),
      },
      facts: {
        channel,
        kind: 'message',
        external_id: m.external_id,
        ...(m.fallback_external_id === undefined ? {} : { fallback_external_id: m.fallback_external_id }),
        in_reply_to: m.in_reply_to,
        thread_hints: [...m.thread_hints],
        provider_message_id: m.provider_message_id,
        provider_thread_id: m.provider_thread_id,
        occurred_at: occurred.toISOString(),
        subject: m.subject,
        participants: m.participants.map((p) => ({
          kind: p.kind,
          value: p.value,
          ...(p.name === undefined ? {} : { name: p.name }),
          role: p.role,
        })),
        sent_by_connection: m.sent_by_connection,
        attachments: m.attachments.map((a, position) => ({
          position,
          inline: a.inline === true,
          content_id: a.content_id ?? null,
        })),
      },
      raw: {
        ext: m.original.ext,
        content_type: m.original.content_type,
        size: m.original.bytes.length,
        open: async () => m.original.bytes,
      },
    }
  }
  return {
    channel,
    readMessage: async (_conn, id) => {
      const m = byId.get(id)
      return m ? channelMessage(m) : { skip: 'unknown_message' }
    },
    fetchAttachment: async (_conn, md) => {
      const data = byId.get(md.message ?? '')?.attachments[Number(md.index)]?.bytes
      if (!data) throw new Error('the attachment was not passed')
      return { body: new Response(data as BodyInit).body as ReadableStream<Uint8Array>, size: data.length }
    },
  }
}

const num = (v: unknown): string => (v === null || v === undefined ? '' : String(v))

export function createConnectorHost(deps: ConnectorHostDeps, connector: HostBinding): ConnectorHostApi {
  const internal: StorageIdentity = { kind: 'internal', organizationId: deps.organizationId }
  const asOwner = (ownerId: string): StorageIdentity => ({
    kind: 'tenant',
    actorId: ownerId,
    organizationId: deps.organizationId,
  })

  /** One read: the connection with its owner and its own address, and its capture settings. Null when there is no such connection. */
  async function load(id: string): Promise<{ row: ConnectionRow; settings: CaptureSettings | null } | null> {
    const op = defineOperation<{ row: ConnectionRow | null; settings: CaptureSettings | null }>({
      name: 'connectors.host_connection',
      mutates: false,
      reads: (qc) => ({
        row: readMaybe(
          sql`select c.id as id, c.account_id as account_id, c.provider as provider, c.connector as connector, c.capabilities as capabilities, c.status as status, c.deleted_at as deleted_at, c.owner_id as owner_id, i.value as address, i.kind as address_kind
            from connections c join identities i on i.id = c.identity_id where c.id = ${id}`.compile(qc.db),
        ),
        settings: captureSettingsRead(qc, id).read,
      }),
      build: (found, qc) =>
        unit({
          steps: [],
          events: [],
          decode: () => {
            const r = found.maybe('row')
            return {
              row: r ? rowOf(r) : null,
              settings: captureSettingsRead(qc, id).decode(found.maybe('settings')),
            }
          },
        }),
    })
    const { row, settings } = (await execute(deps.binding, internal, op)).value
    return row ? { row, settings } : null
  }

  /** The connection when it is one of this connector's live connections; a named refusal otherwise (another connector's, a built-in one, a deleted one, an unknown id). */
  async function own(id: unknown): Promise<{ row: ConnectionRow; settings: CaptureSettings | null }> {
    if (typeof id !== 'string' || id === '') throw new ConnectorHostError('connection_not_found', 'no such connection')
    const found = await load(id)
    if (!found || found.row.deleted_at !== null)
      throw new ConnectorHostError('connection_not_found', 'no such live connection')
    if (found.row.connector !== connector.id)
      throw new ConnectorHostError('connection_not_owned', `the connection is not one of ${connector.id}'s`)
    return found
  }

  async function capture(connectionId: string, input: readonly unknown[]) {
    const { row, settings } = await own(connectionId)
    if (row.status !== 'active')
      throw new ConnectorHostError('connection_not_active', `the connection is ${row.status}`)
    if (!row.capabilities?.includes('capture'))
      throw new ConnectorHostError('capability_missing', 'the connection does not hold capture')
    if (!Array.isArray(input)) throw new ConnectorHostError('invalid_message', 'messages must be a list')
    if (input.length > CAPTURE_MAX_MESSAGES)
      throw new ConnectorHostError('too_many_messages', `at most ${CAPTURE_MAX_MESSAGES} messages per call`)
    const messages: Captured[] = []
    input.forEach((m, i) => {
      const parsed = captured.safeParse(m)
      if (!parsed.success)
        throw new ConnectorHostError(
          'invalid_message',
          `message ${i} is not a captured message (${parsed.error.issues[0]?.path.join('.') || 'shape'})`,
        )
      messages.push(parsed.data)
    })
    // [[CHN213]] D4: a message's channel is the one it names, or the connector's one message channel; a channel the connector does not carry, calendar included, and a missing one among several are `invalid_message`.
    const carried = connector.channels === undefined ? ['email'] : connector.channels.filter((c) => c !== 'calendar')
    const channelOf = new Map<Captured, ChannelName>()
    messages.forEach((m, i) => {
      const named = m.channel ?? (carried.length === 1 ? carried[0] : undefined)
      if (named === undefined || !carried.includes(named))
        throw new ConnectorHostError(
          'invalid_message',
          `message ${i} names no channel ${connector.id} carries (channel)`,
        )
      channelOf.set(m, named as ChannelName)
    })
    if (messages.length === 0 || settings === null) return { captured: 0, existing: 0, skipped: 0 }
    const unique = [...new Set(messages.map((m) => m.provider_message_id))]
    const held = await sourced(deps, connectionId, unique)
    const ctx: PipelineContext = {
      binding: deps.binding,
      organizationId: deps.organizationId,
      actorId: row.owner_id,
      objects: deps.objects,
      streams: deps.streams,
      clock: deps.clock,
      newId: deps.newId,
      randomBytes: deps.randomBytes,
      ...(deps.attachmentMaxBytes ? { attachmentMaxBytes: deps.attachmentMaxBytes } : {}),
      ...(deps.builtIns ? { builtIns: deps.builtIns } : {}),
    }
    // [[CHN213]] D4: one pipeline run per channel, each over a port of its own channel (the usual case is one).
    const total = { captured: 0, existing: held.size, skipped: 0 }
    const exclude = captureFilter(settings, row.address_kind === 'email' ? row.address : null)
    for (const channel of new Set(channelOf.values())) {
      const own = messages.filter((m) => channelOf.get(m) === channel)
      const fresh = [...new Set(own.map((m) => m.provider_message_id))].filter((id) => !held.has(id))
      const result = await captureMessages(ctx, memoryPort(connectionId, channel, own), { id: connectionId }, fresh, {
        exclude,
        contactCreation: settings.contact_creation,
      })
      total.captured += result.captured
      total.existing += result.existing
      total.skipped += Object.values(result.skipped).reduce((a, b) => a + b, 0)
    }
    return total
  }

  /** [[CHN1101]] D4: the shared calendar capture over the passed events, as the connection's owner, no horizon. */
  async function captureEvents(connectionId: string, input: readonly unknown[]): Promise<CalendarCaptureResult> {
    const { row } = await own(connectionId)
    if (row.status !== 'active')
      throw new ConnectorHostError('connection_not_active', `the connection is ${row.status}`)
    if (!row.capabilities?.includes('capture'))
      throw new ConnectorHostError('capability_missing', 'the connection does not hold capture')
    if (!connector.channels?.includes('calendar'))
      throw new ConnectorHostError('channel_missing', `${connector.id} does not carry the calendar channel`)
    if (!Array.isArray(input)) throw new ConnectorHostError('invalid_message', 'events must be a list')
    if (input.length > CAPTURE_MAX_MESSAGES)
      throw new ConnectorHostError('too_many_messages', `at most ${CAPTURE_MAX_MESSAGES} events per call`)
    const entries = input.map((raw, i) => {
      const parsed = calendarEvent.safeParse(raw)
      if (!parsed.success)
        throw new ConnectorHostError(
          'invalid_message',
          `event ${i} is not a captured calendar event (${parsed.error.issues[0]?.path.join('.') || 'shape'})`,
        )
      const event = parsed.data
      const mapped: MappedEvent | null = mapCapturedEvent(
        { ...event, attendees: event.attendees.map(({ name, ...a }) => (name === undefined ? a : { ...a, name })) },
        connectionId,
      )
      return { id: event.external_id, mapped }
    })
    const done = await captureCalendarEntries(deps, connectionId, entries)
    if (done.outcome === 'inactive')
      throw new ConnectorHostError('connection_not_active', 'the connection is not active')
    return {
      created: done.taken,
      updated: done.updated,
      unchanged: done.unchanged,
      skipped: Object.fromEntries(Object.entries(done.skipped).filter(([, n]) => (n ?? 0) > 0)) as Record<
        string,
        number
      >,
      failed: done.failed,
    }
  }

  async function setStatus(connectionId: string, status: string, reason?: string): Promise<void> {
    if (!(STATUSES as readonly string[]).includes(status))
      throw new ConnectorHostError('invalid_status', `a status is one of ${STATUSES.join(', ')}`)
    // [[CHN1150]] D3: the reason is returned through the API as `last_error_code`, so it is a code. Checked, like the status, before the connection is read and before any write.
    if (reason !== undefined && !(typeof reason === 'string' && STATUS_REASON_PATTERN.test(reason)))
      throw new ConnectorHostError(
        'invalid_reason',
        'a reason is a code: a lower-case letter, then lower-case letters, digits and underscores (at most 64)',
      )
    const { row } = await own(connectionId)
    if (row.status === status) return
    const env: PreparedEnv = {
      actor: { id: row.owner_id, kind: 'user' },
      organizationId: deps.organizationId,
      scopes: ScopeSet.parse([]),
      now: deps.clock(),
      newId: deps.newId,
      randomBytes: deps.randomBytes,
    }
    const at = env.now.toISOString()
    const eventId = env.newId()
    const eventExists = sql<SqlBool>`exists (select 1 from "events" where "events"."id" = ${eventId})`
    const op = defineOperation<void>({
      name: 'connectors.host_set_status',
      mutates: true,
      reads: (qc) => ({
        connection: readMaybe(
          selectRecord(connections, qc, env, undefined, { derived: false })
            .where(sql<SqlBool>`${sql.ref('connections.id')} = ${connectionId}`)
            .where(sql<SqlBool>`${sql.ref('connections.connector')} = ${connector.id}`)
            .where(sql<SqlBool>`${sql.ref('connections.status')} <> ${status}`)
            .select(ts.exact(qc, 'connections.updated_at').as('__stamp')),
        ),
      }),
      build: (found, qc) => {
        const r = found.maybe('connection')
        if (!r) return unit({ steps: [], events: [], decode: () => undefined })
        const { __stamp, ...rest } = r as Record<string, unknown>
        const before = toRecord(connections, rest as Row)
        const receipt: EventReceipt = {
          id: eventId,
          type: 'connection.updated',
          resourceType: 'connection',
          resourceId: before.id,
        }
        return unit({
          steps: [
            step(
              qc.db
                .updateTable('connections')
                .set({ status: status as (typeof STATUSES)[number], updated_at: at })
                .where('connections.id', '=', before.id)
                .where('connections.deleted_at', 'is', null)
                .where('connections.connector', '=', connector.id)
                .where(sql<SqlBool>`${ts.exact(qc, 'connections.updated_at')} = ${String(__stamp)}`),
              'first-mutation',
              { expect: 'affected' },
            ),
            step(
              eventStatement(qc, {
                id: eventId,
                at,
                actorId: row.owner_id,
                type: 'connection.updated',
                resourceType: 'connection',
                resourceId: before.id,
                before,
                after: afterOf(connections),
              }),
              'first-event',
            ),
            // [[CHN1150]] D2: the reason lives on the connection's `mail` stream row, in this unit (machinery, no event; the status change's `connection.updated` is the event). A move to `active` clears it where a row exists; any other move
            // upserts the row with the reason (null when none) and the change's time (decision 1150.15), `ON CONFLICT` for invariant 3. A connector connection usually has no row yet.
            status === 'active'
              ? step(
                  qc.db
                    .updateTable('connection_sync_streams')
                    .set({ last_error_code: null, last_error_at: null })
                    .where('connection_id', '=', before.id)
                    .where('stream', '=', MAIL_STREAM),
                )
              : step(
                  qc.db
                    .insertInto('connection_sync_streams')
                    .values({
                      connection_id: before.id,
                      stream: MAIL_STREAM,
                      last_error_code: reason ?? null,
                      last_error_at: at,
                      created_by: row.owner_id,
                      created_at: at,
                    })
                    .onConflict((oc) =>
                      oc
                        .columns(['connection_id', 'stream'])
                        .doUpdateSet({ last_error_code: reason ?? null, last_error_at: at }),
                    ),
                ),
            assertStep(qc, eventExists),
          ],
          events: [receipt],
          decode: () => undefined,
        })
      },
    })
    for (let attempt = 0; ; attempt++) {
      try {
        await execute(deps.binding, asOwner(row.owner_id), op)
        break
      } catch (err) {
        // Another writer changed the row between plan and commit: the retry re-reads (a row already in the status writes nothing).
        if (err instanceof UnitDriftError && attempt < 2) continue
        throw err
      }
    }
    // The reason is also logged by connector name ([[CHN1150]] D3 keeps it a code, so the line never carries content).
    console.warn(
      `[connector] ${connector.id}: connection ${connectionId} is now ${status}${reason ? ` (${reason.slice(0, 120)})` : ''}`,
    )
  }

  /** [[CHN211]] D10: the subset of the ids already in `message_sources` for this connection, in the order asked, each once. Read-only. */
  async function known(connectionId: string, ids: readonly string[]): Promise<string[]> {
    if (!Array.isArray(ids)) throw new ConnectorHostError('invalid_message', 'ids must be a list')
    if (ids.length > KNOWN_MAX_IDS)
      throw new ConnectorHostError('too_many_ids', `at most ${KNOWN_MAX_IDS} ids per call`)
    await own(connectionId)
    const unique = [...new Set(ids)]
    if (unique.length === 0) return []
    const held = await sourced(deps, connectionId, unique)
    return unique.filter((id) => held.has(id))
  }

  /** [[CHN211]] D11: the stream a connector's cursor `name` lives on; the `connector:` prefix is reserved for this. */
  const streamOf = (name: unknown): string => {
    if (typeof name !== 'string' || !CURSOR_NAME.test(name))
      throw new ConnectorHostError(
        'invalid_cursor',
        'a cursor name is a lower-case letter, then lower-case letters, digits and hyphens (at most 40)',
      )
    return `connector:${connector.id}:${name}`
  }

  async function cursor(connectionId: string, name: string): Promise<string | null> {
    const stream = streamOf(name)
    await own(connectionId)
    const op = defineOperation<string | null>({
      name: 'connectors.host_cursor',
      mutates: false,
      reads: (qc) => ({
        row: readMaybe(
          qc.db
            .selectFrom('connection_sync_streams')
            .select('connection_sync_streams.cursor')
            .where('connection_sync_streams.connection_id', '=', connectionId)
            .where('connection_sync_streams.stream', '=', stream),
        ),
      }),
      build: (found) =>
        unit({
          steps: [],
          events: [],
          decode: () => {
            const r = found.maybe('row')
            return r && r.cursor !== null && r.cursor !== undefined ? String(r.cursor) : null
          },
        }),
    })
    return (await execute(deps.binding, internal, op)).value
  }

  /** Machinery, no event, no lease (the table is on `api-routes`' list of writes that emit none): a value upserts the stream's row, `null` clears the cursor of a row that exists and creates nothing. */
  async function setCursor(connectionId: string, name: string, value: string | null): Promise<void> {
    const stream = streamOf(name)
    if (value !== null && (typeof value !== 'string' || value.length < 1 || value.length > CURSOR_MAX_LENGTH))
      throw new ConnectorHostError('invalid_cursor', `a cursor is null or 1 to ${CURSOR_MAX_LENGTH} characters`)
    const { row } = await own(connectionId)
    const at = deps.clock().toISOString()
    const op = defineOperation<void>({
      name: 'connectors.host_set_cursor',
      mutates: true,
      reads: () => ({}),
      build: (_found, qc) =>
        unit({
          steps: [
            value === null
              ? step(
                  qc.db
                    .updateTable('connection_sync_streams')
                    .set({ cursor: null })
                    .where('connection_id', '=', connectionId)
                    .where('stream', '=', stream),
                )
              : step(
                  qc.db
                    .insertInto('connection_sync_streams')
                    .values({
                      connection_id: connectionId,
                      stream,
                      cursor: value,
                      created_by: row.owner_id,
                      created_at: at,
                    })
                    .onConflict((oc) => oc.columns(['connection_id', 'stream']).doUpdateSet({ cursor: value })),
                ),
          ],
          events: [],
          decode: () => undefined,
        }),
    })
    await execute(deps.binding, internal, op)
  }

  /**
   * [[CHN1152]] D3, D4: a connector's sync outcome on the connection's `mail` stream row (the row `setStatus` writes its reason to): `ok` sets `last_synced_at` and clears the error, an error sets `last_error_code` and `last_error_at` and keeps the last success.
   * Machinery, no event (invariant 5, the row is on `api-routes`' list); `ON CONFLICT`, as the status reason's upsert (invariant 3). The code is checked, like `setStatus`'s reason, before the connection is read.
   */
  async function recordSync(connectionId: string, outcome: { ok: true } | { ok: false; code: string }): Promise<void> {
    const o = outcome as { ok?: unknown; code?: unknown } | null | undefined
    const valid =
      typeof o === 'object' &&
      o !== null &&
      (o.ok === true || (o.ok === false && typeof o.code === 'string' && STATUS_REASON_PATTERN.test(o.code)))
    if (!valid)
      throw new ConnectorHostError(
        'invalid_reason',
        'a sync outcome is { ok: true } or { ok: false, code }, a code being a lower-case letter, then lower-case letters, digits and underscores (at most 64)',
      )
    const { row } = await own(connectionId)
    const at = deps.clock().toISOString()
    const failure = o.ok === false ? (o.code as string) : null
    const op = defineOperation<void>({
      name: 'connectors.host_record_sync',
      mutates: true,
      reads: () => ({}),
      build: (_found, qc) =>
        unit({
          steps: [
            step(
              qc.db
                .insertInto('connection_sync_streams')
                .values({
                  connection_id: connectionId,
                  stream: MAIL_STREAM,
                  last_synced_at: failure === null ? at : null,
                  last_success_at: failure === null ? at : null,
                  last_error_code: failure,
                  last_error_at: failure === null ? null : at,
                  created_by: row.owner_id,
                  created_at: at,
                })
                .onConflict((oc) =>
                  oc
                    .columns(['connection_id', 'stream'])
                    .doUpdateSet(
                      failure === null
                        ? { last_synced_at: at, last_success_at: at, last_error_code: null, last_error_at: null }
                        : { last_error_code: failure, last_error_at: at },
                    ),
                ),
            ),
          ],
          events: [],
          decode: () => undefined,
        }),
    })
    await execute(deps.binding, internal, op)
  }

  return {
    capture,
    captureEvents,
    setStatus,
    recordSync,
    async connections() {
      const op = defineOperation<ConnectionRow[]>({
        name: 'connectors.host_connections',
        mutates: false,
        reads: (qc) => ({
          rows: readSet(
            sql`select c.id as id, c.account_id as account_id, c.provider as provider, c.connector as connector, c.capabilities as capabilities, c.status as status, c.deleted_at as deleted_at, c.owner_id as owner_id, i.value as address, i.kind as address_kind
              from connections c join identities i on i.id = c.identity_id
              where c.connector = ${connector.id} and c.deleted_at is null order by c.connected_at, c.id`.compile(
              qc.db,
            ),
          ),
        }),
        build: (found) => unit({ steps: [], events: [], decode: () => found.all('rows').map(rowOf) }),
      })
      return (await execute(deps.binding, internal, op)).value.map((r) => ({
        id: r.id,
        account_id: r.account_id,
        capabilities: r.capabilities ?? [],
        address: r.address,
        status: r.status,
      }))
    },
    settings: () => deps.ports.settings(connector.provider.id),
    async credentials(connectionId) {
      await own(connectionId)
      return deps.ports.credential(connectionId)
    },
    async storeCredential(connectionId, credential) {
      const { row } = await own(connectionId)
      if (credential === undefined || credential === null)
        throw new ConnectorHostError('invalid_credential', 'a credential is a value, not nothing')
      await deps.ports.storeCredential(connectionId, row.owner_id, credential)
    },
    known,
    cursor,
    setCursor,
    workflow(name: string) {
      if (typeof name !== 'string' || !connector.workflows || !Object.hasOwn(connector.workflows, name))
        throw new ConnectorHostError('workflow_unknown', `${connector.id} declares no Workflow named ${String(name)}`)
      const binding = deps.workflowBinding?.(connector.id, name)
      if (binding === undefined || binding === null)
        throw new ConnectorHostError('workflow_unavailable', `the Workflow ${name} has no binding on this instance`)
      return binding as ReturnType<ConnectorHostApi['workflow']>
    },
  }
}

function rowOf(r: Row): ConnectionRow {
  const caps = r.capabilities
  return {
    id: String(r.id),
    account_id: String(r.account_id),
    provider: String(r.provider),
    connector: r.connector === null || r.connector === undefined ? null : String(r.connector),
    capabilities:
      caps === null || caps === undefined ? null : ((typeof caps === 'string' ? JSON.parse(caps) : caps) as string[]),
    status: String(r.status),
    deleted_at: r.deleted_at === null || r.deleted_at === undefined ? null : num(r.deleted_at),
    owner_id: String(r.owner_id),
    address: String(r.address),
    address_kind: String(r.address_kind),
  }
}
