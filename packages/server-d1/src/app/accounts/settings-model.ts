// [[UI468]] P2, P3 ([[UI458]] D7): the capture-settings form as a pure model. Record to form values; form values to the `connections.update` body with only the changed fields.
// Labels and blocked senders compare as sets (order carries no meaning for capture), blocked senders lowercased as the server stores them, so a reload never shows a spurious change.
// Client refusals are the cheap rules only (no labels at all); everything else is the server's `400`.
export type ContactCreation = 'sent' | 'sent_and_received' | 'none'

/** P2: the system labels offered as switches, by name, in this order. */
export const SYSTEM_LABEL_OPTIONS: { id: string; name: string }[] = [
  { id: 'INBOX', name: 'Inbox' },
  { id: 'SENT', name: 'Sent' },
  { id: 'STARRED', name: 'Starred' },
  { id: 'IMPORTANT', name: 'Important' },
  { id: 'CATEGORY_PERSONAL', name: 'Personal tab' },
  { id: 'CATEGORY_SOCIAL', name: 'Social tab' },
  { id: 'CATEGORY_PROMOTIONS', name: 'Promotions tab' },
  { id: 'CATEGORY_UPDATES', name: 'Updates tab' },
  { id: 'CATEGORY_FORUMS', name: 'Forums tab' },
]
const SYSTEM_IDS = SYSTEM_LABEL_OPTIONS.map((o) => o.id)

export interface SettingsValues {
  /** [[CHN1163]] D29: the connection's own address; edited only where the view offers the field (a connector connection addressed by email). */
  address: string
  /** The checked system labels (ids, offered order). */
  labels: string[]
  /** Every other stored label id, the editor's list. */
  otherLabels: string[]
  /** Blocked senders as their values (an address or a domain). */
  blocked: string[]
  excludeGroupAddresses: boolean
  excludePersonalDomains: boolean
  contactCreation: ContactCreation
  /** [[CHN986]] ([[CHN983]] D4): the three Google Calendar switches. */
  capturePrivateEvents: boolean
  captureInternalEvents: boolean
  captureEventsWithoutContact: boolean
}
export interface CaptureRecord {
  capture_labels?: string[]
  blocked_senders?: Array<{ kind: 'address' | 'domain'; value: string }>
  exclude_group_addresses?: boolean
  exclude_personal_domains?: boolean
  contact_creation?: ContactCreation
  capture_private_events?: boolean
  capture_internal_events?: boolean
  capture_events_without_contact?: boolean
}
export interface UpdateBody {
  address?: string
  capture_labels?: string[]
  blocked_senders?: Array<{ kind: 'address' | 'domain'; value: string }>
  exclude_group_addresses?: boolean
  exclude_personal_domains?: boolean
  contact_creation?: ContactCreation
  capture_private_events?: boolean
  capture_internal_events?: boolean
  capture_events_without_contact?: boolean
}
export type UpdateResult =
  | { kind: 'unchanged' }
  | { kind: 'invalid'; message: string }
  | { kind: 'changes'; body: UpdateBody }

export const NO_LABELS = 'Choose at least one label.'
export const NOT_AN_ADDRESS = 'Enter an email address, such as name@example.com.'
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** [[CHN983]] D1: the permission a Google connection needs for its calendar to be read. */
export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly'
/** [[CHN983]] D17: the Calendar group's switches, in the order they are offered. */
export const CALENDAR_SWITCHES = [
  { value: 'capturePrivateEvents', field: 'capture_private_events', label: 'Capture private events' },
  {
    value: 'captureInternalEvents',
    field: 'capture_internal_events',
    label: 'Capture internal-only events (including ones with only you)',
  },
  {
    value: 'captureEventsWithoutContact',
    field: 'capture_events_without_contact',
    label: 'Capture events with no existing contact',
  },
] as const

const SOON = 'Vibase tries again within a minute.'
const UNFINISHED = `The calendar could not be read to the end. ${SOON}`
const CALENDAR_ERRORS: Record<string, string> = {
  calendar_scope_missing: 'Calendar access was removed at Google. Reconnect to grant it again.',
  calendar_api_disabled:
    "The Google Calendar API is not enabled in this instance's Google Cloud project. Vibase tries again every hour.",
  calendar_rate_limited: `Google asked Vibase to slow down. ${SOON}`,
  calendar_server_error: `Google Calendar had an error. ${SOON}`,
  calendar_request_failed: `Google Calendar refused the request. ${SOON}`,
  calendar_sync_expired: UNFINISHED,
  calendar_page_changed: UNFINISHED,
  invalid_grant: 'Google no longer accepts this connection. Reconnect it from Connected accounts.',
}
/** A `calendar_last_error_code` in words; a code this page does not know is shown as it is. */
export const calendarErrorText = (code: string): string => CALENDAR_ERRORS[code] ?? `Calendar sync failed (${code}).`

export function valuesFromRecord(r: CaptureRecord, address = ''): SettingsValues {
  const stored = r.capture_labels ?? []
  return {
    address,
    labels: SYSTEM_IDS.filter((id) => stored.includes(id)),
    otherLabels: stored.filter((id) => !SYSTEM_IDS.includes(id)),
    blocked: (r.blocked_senders ?? []).map((b) => b.value),
    excludeGroupAddresses: r.exclude_group_addresses ?? false,
    excludePersonalDomains: r.exclude_personal_domains ?? false,
    contactCreation: r.contact_creation ?? 'sent',
    capturePrivateEvents: r.capture_private_events ?? false,
    captureInternalEvents: r.capture_internal_events ?? false,
    captureEventsWithoutContact: r.capture_events_without_contact ?? false,
  }
}

/** The labels as sent: checked system labels in the offered order, then the editor's ids, deduplicated. */
function labelList(v: SettingsValues): string[] {
  return [...new Set([...SYSTEM_IDS.filter((id) => v.labels.includes(id)), ...v.otherLabels])]
}
const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const x = new Set(a)
  const y = new Set(b)
  return x.size === y.size && [...x].every((v) => y.has(v))
}
const lower = (list: readonly string[]) => list.map((v) => v.trim().toLowerCase())

/** D7: a value containing `@` is an address, else a domain. */
export const blockedEntry = (value: string): { kind: 'address' | 'domain'; value: string } => ({
  kind: value.includes('@') ? 'address' : 'domain',
  value,
})

export function buildUpdate(initial: SettingsValues, current: SettingsValues): UpdateResult {
  const body: UpdateBody = {}
  const labels = labelList(current)
  // A connector's connection keeps no Gmail labels: an empty list that was empty already is not a refusal.
  if (labels.length === 0 && labelList(initial).length > 0) return { kind: 'invalid', message: NO_LABELS }
  const address = current.address.trim()
  if (address !== initial.address.trim()) {
    if (!EMAIL_SHAPE.test(address)) return { kind: 'invalid', message: NOT_AN_ADDRESS }
    body.address = address
  }
  if (!sameSet(labels, labelList(initial))) body.capture_labels = labels
  if (!sameSet(lower(current.blocked), lower(initial.blocked))) body.blocked_senders = current.blocked.map(blockedEntry)
  if (current.excludeGroupAddresses !== initial.excludeGroupAddresses)
    body.exclude_group_addresses = current.excludeGroupAddresses
  if (current.excludePersonalDomains !== initial.excludePersonalDomains)
    body.exclude_personal_domains = current.excludePersonalDomains
  if (current.contactCreation !== initial.contactCreation) body.contact_creation = current.contactCreation
  for (const s of CALENDAR_SWITCHES) if (current[s.value] !== initial[s.value]) body[s.field] = current[s.value]
  return Object.keys(body).length === 0 ? { kind: 'unchanged' } : { kind: 'changes', body }
}

/** D7: what a `connections.update` answer means. `400` is shown, `403 not_connection_owner` and `404` mean ownership or existence changed (read the view again). */
/** [[CHN1163]] D29: a refusal of a save that carried an address, in words (the server's own text names ids and codes); null when it is not one of the address's. */
export function addressErrorText(r: { status: number; code?: string; message?: string }): string | null {
  if (r.code === 'capture_owned')
    return 'Another connected account already captures mail for this address. Disconnect that one first, or use another address.'
  if (r.status === 400 && r.code === 'validation_error' && r.message?.startsWith('address')) return NOT_AN_ADDRESS
  if (r.code === 'address_not_editable') return "This account's address cannot be changed."
  return null
}

export function saveAction(r: { status: number; code?: string }): 'saved' | 'invalid' | 'reload' | 'failed' {
  if (r.status === 200) return 'saved'
  if (r.status === 400) return 'invalid'
  if (r.status === 404 || (r.status === 403 && r.code === 'not_connection_owner')) return 'reload'
  return 'failed'
}
