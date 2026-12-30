// The fake host (CHN1072, 1070.9): what a connector author tests against. Seeded connections, settings and credentials; it records what the connector did and refuses what core's host refuses, with the same codes.
import { ConnectorHostError } from './host-error.js'
import { CONNECTOR_CHANNELS, INTEGRATION_NAME_PATTERN, STATUS_REASON_PATTERN } from './types.js'
import type {
  CalendarCaptureResult,
  Capability,
  CapturedCalendarEvent,
  CapturedMessage,
  ConnectorChannel,
  CaptureResult,
  ConnectionStatus,
  ConnectorHost,
  HostConnection,
  SyncOutcome,
  WorkflowBinding,
} from './types.js'

/** [[CHN1152]] D3, as core's host: an outcome is `{ ok: true }` or `{ ok: false, code }` with a code `STATUS_REASON_PATTERN` accepts; anything else is `invalid_reason`, before the connection is looked up. */
function assertSyncOutcome(outcome: unknown): void {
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
}

/** At most this many messages per capture call, as core's host. */
const CAPTURE_MAX_MESSAGES = 25
/** At most this many ids per `known` call, and the bounds of a cursor value, as core's host ([[CHN211]] D10, D11). */
const KNOWN_MAX_IDS = 100
const CURSOR_MAX_LENGTH = 8192
const EVENT_KEYS = new Set([
  'external_id',
  'ical_uid',
  'status',
  'start_at',
  'end_at',
  'all_day',
  'title',
  'location',
  'private',
  'booked_at',
  'attendees',
])
const ATTENDEE_KEYS = new Set(['address', 'name', 'role', 'response'])
/** The shape core's host checks a captured calendar event against, in plain checks: the same refusals, none of the zod. */
function validEvent(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const x = v as Record<string, unknown>
  if (Object.keys(x).some((k) => !EVENT_KEYS.has(k))) return false
  // No maximum on the ids, as core's host: the mapper skips an id over the bounds.
  if (typeof x.external_id !== 'string' || x.external_id === '') return false
  if (x.ical_uid !== undefined && (typeof x.ical_uid !== 'string' || x.ical_uid === '')) return false
  for (const k of ['title', 'location'])
    if (x[k] !== undefined && x[k] !== null && typeof x[k] !== 'string') return false
  for (const k of ['all_day', 'private']) if (x[k] !== undefined && typeof x[k] !== 'boolean') return false
  if (x.status !== 'confirmed' && x.status !== 'tentative' && x.status !== 'cancelled') return false
  for (const k of ['start_at', 'end_at', 'booked_at'])
    if (
      x[k] !== undefined &&
      (typeof x[k] !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(x[k]) || Number.isNaN(Date.parse(x[k])))
    )
      return false
  if (x.status !== 'cancelled' && (x.start_at === undefined || x.end_at === undefined)) return false
  if (!Array.isArray(x.attendees)) return false
  return x.attendees.every((a) => {
    if (typeof a !== 'object' || a === null) return false
    const p = a as Record<string, unknown>
    if (Object.keys(p).some((k) => !ATTENDEE_KEYS.has(k))) return false
    if (p.name !== undefined && typeof p.name !== 'string') return false
    return (
      typeof p.address === 'string' &&
      p.address !== '' &&
      (p.role === 'organizer' || p.role === 'attendee') &&
      ['needs_action', 'accepted', 'declined', 'tentative'].includes(String(p.response))
    )
  })
}
const STATUSES: readonly ConnectionStatus[] = ['active', 'reauth_required', 'suspended']

export interface FakeConnection {
  id: string
  /** The account the connection is of ([[CHN1124]] D7); the connection's id when not given. */
  account_id?: string
  capabilities: readonly Capability[]
  /** `active` unless given. */
  status?: ConnectionStatus
  address?: string
}

export interface FakeHostOptions {
  connections?: readonly FakeConnection[]
  /** What `host.settings()` answers. */
  settings?: Readonly<Record<string, string>>
  /** The credential of each connection id; a connection with none answers `null`. */
  credentials?: Readonly<Record<string, unknown>>
  /** The channels of the connector this host stands for ([[CHN1101]]): `captureEvents` refuses `channel_missing` unless `calendar` is among them. Every channel when absent for `captureEvents`; a connector with none declared captures email messages, as core's host reads it. */
  channels?: readonly ConnectorChannel[]
  /** The names of the Workflows the connector declares: `host.workflow(name)` answers a binding for these and refuses any other name. */
  workflows?: readonly string[]
}

/** What the connector did through the host, in order. */
export interface FakeHostRecord {
  captures: Array<{ connection_id: string; messages: readonly CapturedMessage[] }>
  eventCaptures: Array<{ connection_id: string; events: readonly CapturedCalendarEvent[] }>
  statuses: Array<{ connection_id: string; status: ConnectionStatus; reason?: string }>
  syncs: Array<{ connection_id: string; outcome: SyncOutcome }>
  storedCredentials: Array<{ connection_id: string; credential: unknown }>
  workflowCreations: Array<{ name: string; options: { id?: string; params?: unknown } | undefined }>
}

export interface FakeHost extends ConnectorHost {
  readonly recorded: FakeHostRecord
}

export function createFakeHost(options: FakeHostOptions = {}): FakeHost {
  const connections = new Map(
    (options.connections ?? []).map((c) => [c.id, { ...c, status: c.status ?? ('active' as ConnectionStatus) }]),
  )
  const credentials = new Map(Object.entries(options.credentials ?? {}))
  const declared = new Set(options.workflows ?? [])
  const captured = new Map<string, Set<string>>()
  const channels: readonly string[] = options.channels ?? CONNECTOR_CHANNELS
  // [[CHN213]] D4: the channels a message may take: the connector's, but `calendar`; a connector that declares none carries email, as core's host reads it.
  const messageChannels: readonly string[] =
    options.channels === undefined ? ['email'] : options.channels.filter((c) => c !== 'calendar')
  const events = new Map<string, Set<string>>()
  const cursors = new Map<string, string>()
  const cursorName = (name: unknown) => {
    if (typeof name !== 'string' || !INTEGRATION_NAME_PATTERN.test(name))
      throw new ConnectorHostError(
        'invalid_cursor',
        'a cursor name is a lower-case letter, then lower-case letters, digits and hyphens (at most 40)',
      )
  }
  const recorded: FakeHostRecord = {
    captures: [],
    eventCaptures: [],
    statuses: [],
    syncs: [],
    storedCredentials: [],
    workflowCreations: [],
  }

  const own = (id: unknown) => {
    const c = typeof id === 'string' ? connections.get(id) : undefined
    if (!c) throw new ConnectorHostError('connection_not_found', 'no such live connection')
    return c
  }

  return {
    recorded,
    async capture(connectionId: string, messages: readonly CapturedMessage[]): Promise<CaptureResult> {
      const c = own(connectionId)
      if (c.status !== 'active') throw new ConnectorHostError('connection_not_active', `the connection is ${c.status}`)
      if (!c.capabilities.includes('capture'))
        throw new ConnectorHostError('capability_missing', 'the connection does not hold capture')
      if (!Array.isArray(messages)) throw new ConnectorHostError('invalid_message', 'messages must be a list')
      if (messages.length > CAPTURE_MAX_MESSAGES)
        throw new ConnectorHostError('too_many_messages', `at most ${CAPTURE_MAX_MESSAGES} messages per call`)
      messages.forEach((m, i) => {
        const channel =
          (m as { channel?: unknown }).channel ?? (messageChannels.length === 1 ? messageChannels[0] : undefined)
        if (typeof channel !== 'string' || !messageChannels.includes(channel))
          throw new ConnectorHostError(
            'invalid_message',
            `message ${i} names no channel this connector carries (channel)`,
          )
      })
      recorded.captures.push({ connection_id: connectionId, messages })
      const held = captured.get(connectionId) ?? new Set<string>()
      captured.set(connectionId, held)
      let fresh = 0
      let existing = 0
      for (const id of new Set(messages.map((m) => m.provider_message_id))) {
        if (held.has(id)) existing++
        else {
          held.add(id)
          fresh++
        }
      }
      return { captured: fresh, existing, skipped: 0 }
    },
    async captureEvents(connectionId: string, input: readonly CapturedCalendarEvent[]): Promise<CalendarCaptureResult> {
      const c = own(connectionId)
      if (c.status !== 'active') throw new ConnectorHostError('connection_not_active', `the connection is ${c.status}`)
      if (!c.capabilities.includes('capture'))
        throw new ConnectorHostError('capability_missing', 'the connection does not hold capture')
      if (!channels.includes('calendar'))
        throw new ConnectorHostError('channel_missing', 'the connector does not carry the calendar channel')
      if (!Array.isArray(input)) throw new ConnectorHostError('invalid_message', 'events must be a list')
      if (input.length > CAPTURE_MAX_MESSAGES)
        throw new ConnectorHostError('too_many_messages', `at most ${CAPTURE_MAX_MESSAGES} events per call`)
      input.forEach((v, i) => {
        if (!validEvent(v))
          throw new ConnectorHostError('invalid_message', `event ${i} is not a captured calendar event`)
      })
      recorded.eventCaptures.push({ connection_id: connectionId, events: input })
      const held = events.get(connectionId) ?? new Set<string>()
      events.set(connectionId, held)
      const result: {
        created: number
        updated: number
        unchanged: number
        skipped: Record<string, number>
        failed: number
      } = {
        created: 0,
        updated: 0,
        unchanged: 0,
        skipped: {},
        failed: 0,
      }
      for (const event of input) {
        if (held.has(event.external_id)) result.updated++
        else if (event.status === 'cancelled')
          result.skipped.cancelled_unknown = (result.skipped.cancelled_unknown ?? 0) + 1
        else {
          held.add(event.external_id)
          result.created++
        }
      }
      return result
    },
    async known(connectionId: string, ids: readonly string[]): Promise<string[]> {
      if (!Array.isArray(ids)) throw new ConnectorHostError('invalid_message', 'ids must be a list')
      if (ids.length > KNOWN_MAX_IDS)
        throw new ConnectorHostError('too_many_ids', `at most ${KNOWN_MAX_IDS} ids per call`)
      own(connectionId)
      const held = captured.get(connectionId)
      return [...new Set(ids)].filter((id) => held?.has(id) === true)
    },
    async cursor(connectionId: string, name: string): Promise<string | null> {
      cursorName(name)
      own(connectionId)
      return cursors.get(`${connectionId}\u0000${name}`) ?? null
    },
    async setCursor(connectionId: string, name: string, value: string | null): Promise<void> {
      cursorName(name)
      if (value !== null && (typeof value !== 'string' || value.length < 1 || value.length > CURSOR_MAX_LENGTH))
        throw new ConnectorHostError('invalid_cursor', `a cursor is null or 1 to ${CURSOR_MAX_LENGTH} characters`)
      own(connectionId)
      const key = `${connectionId}\u0000${name}`
      if (value === null) cursors.delete(key)
      else cursors.set(key, value)
    },
    async setStatus(connectionId: string, status: ConnectionStatus, reason?: string): Promise<void> {
      if (!STATUSES.includes(status))
        throw new ConnectorHostError('invalid_status', `a status is one of ${STATUSES.join(', ')}`)
      if (reason !== undefined && !(typeof reason === 'string' && STATUS_REASON_PATTERN.test(reason)))
        throw new ConnectorHostError(
          'invalid_reason',
          'a reason is a code: a lower-case letter, then lower-case letters, digits and underscores (at most 64)',
        )
      const c = own(connectionId)
      c.status = status
      recorded.statuses.push({ connection_id: connectionId, status, ...(reason === undefined ? {} : { reason }) })
    },
    async recordSync(connectionId: string, outcome: SyncOutcome): Promise<void> {
      assertSyncOutcome(outcome)
      own(connectionId)
      recorded.syncs.push({ connection_id: connectionId, outcome })
    },
    async connections(): Promise<readonly HostConnection[]> {
      return [...connections.values()].map((c) => ({
        id: c.id,
        account_id: c.account_id ?? c.id,
        capabilities: c.capabilities,
        status: c.status,
        ...(c.address === undefined ? {} : { address: c.address }),
      }))
    },
    async settings() {
      return { ...(options.settings ?? {}) }
    },
    async credentials(connectionId: string) {
      own(connectionId)
      return credentials.has(connectionId) ? credentials.get(connectionId) : null
    },
    async storeCredential(connectionId: string, credential: unknown): Promise<void> {
      own(connectionId)
      if (credential === undefined || credential === null)
        throw new ConnectorHostError('invalid_credential', 'a credential is a value, not nothing')
      credentials.set(connectionId, credential)
      recorded.storedCredentials.push({ connection_id: connectionId, credential })
    },
    workflow(name: string): WorkflowBinding {
      if (!declared.has(name))
        throw new ConnectorHostError('workflow_unknown', `this connector declares no Workflow named ${name}`)
      return {
        create: async (createOptions) => {
          recorded.workflowCreations.push({ name, options: createOptions })
          return { id: createOptions?.id ?? `${name}-${recorded.workflowCreations.length}` }
        },
        get: async (id) => ({ id }),
      }
    },
  }
}
