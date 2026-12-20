import type { InstalledConnector } from '../connections/installed.js'
import { ApiError } from '../errors.js'
import { AUTOMATION_NAME_PATTERN } from '../resources/agents.js'

// [[API1093]] ([[API1087]] D23, D33): the inbound presets the installed connectors contribute, parsed at runtime from the structural `InstalledConnector.inbound` (`unknown`: core imports nothing of the connector kit, 1069.18). A malformed
// entry is not a preset (the kit's `defineConnector` refuses one, and a hand-built object is ignored here rather than half-trusted): the integration is then unknown. Two installed connectors offering one name are refused at deploy
// ([[API1099]]); given both anyway, the first in list order answers.

/** The data scheme of a preset, as the endpoint's generic columns hold it. */
export interface PresetScheme {
  scheme: 'hmac' | 'hmac_timestamped' | 'standard_webhooks'
  signature_header: string | null
  signature_encoding: 'hex' | 'base64' | null
  signature_prefix: string | null
}

/** What a verify callback is given (the kit's `InboundVerifyInput`). */
export interface VerifyInput {
  body: Uint8Array
  headers: Headers
  secrets: string[]
}

/** What a normalizer is given: D13's read of the stored delivery. */
export interface NormalizeInput {
  content_type: string
  headers: Record<string, string>
  body: string
  json?: unknown
  form?: Record<string, string | string[]>
}

export interface InboundPreset {
  connector: string
  integration: string
  /** A data scheme (expanded into the endpoint's columns), or null when `verify` is a callback. */
  data: PresetScheme | null
  verify: ((input: VerifyInput) => Promise<boolean> | boolean) | null
  eventId: { header: string } | { field: string } | null
  unsigned: boolean
  normalize: ((input: NormalizeInput) => unknown) | null
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const HEADER = /^[A-Za-z0-9_-]{1,100}$/
const PREFIX = /^[\x20-\x7e]{1,100}$/
const EVENT_FIELD = /^[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64}){0,2}$/

function dataScheme(v: Record<string, unknown>): PresetScheme | null {
  const header = typeof v.signature_header === 'string' && HEADER.test(v.signature_header) ? v.signature_header : null
  const prefix = typeof v.signature_prefix === 'string' && PREFIX.test(v.signature_prefix) ? v.signature_prefix : null
  if (v.scheme === 'hmac') {
    if (header === null || (v.signature_encoding !== 'hex' && v.signature_encoding !== 'base64')) return null
    return {
      scheme: 'hmac',
      signature_header: header,
      signature_encoding: v.signature_encoding,
      signature_prefix: prefix,
    }
  }
  if (v.scheme === 'hmac_timestamped')
    return header === null
      ? null
      : { scheme: 'hmac_timestamped', signature_header: header, signature_encoding: null, signature_prefix: null }
  if (v.scheme === 'standard_webhooks')
    return { scheme: 'standard_webhooks', signature_header: null, signature_encoding: null, signature_prefix: null }
  return null
}

function parsePreset(connector: string, integration: string, raw: unknown): InboundPreset | null {
  if (!isObject(raw)) return null
  let data: PresetScheme | null = null
  let verify: InboundPreset['verify'] = null
  if (typeof raw.verify === 'function') verify = raw.verify as InboundPreset['verify']
  else if (isObject(raw.verify)) {
    data = dataScheme(raw.verify)
    if (data === null) return null
  } else return null
  let eventId: InboundPreset['eventId'] = null
  if (raw.event_id !== undefined) {
    const e = raw.event_id
    if (isObject(e) && typeof e.header === 'string' && HEADER.test(e.header)) eventId = { header: e.header }
    else if (isObject(e) && typeof e.field === 'string' && EVENT_FIELD.test(e.field)) eventId = { field: e.field }
    else return null
  }
  if (raw.normalize !== undefined && typeof raw.normalize !== 'function') return null
  return {
    connector,
    integration,
    data,
    verify,
    eventId,
    unsigned: raw.unsigned === true,
    normalize: (raw.normalize as InboundPreset['normalize']) ?? null,
  }
}

/** The presets of an installed list, by integration name; the first connector offering a name answers. Parsed on each call: the list is short, and a list changed in place is never stale. */
export function installedPresets(
  connectors: readonly InstalledConnector[] | undefined,
): ReadonlyMap<string, InboundPreset> {
  const out = new Map<string, InboundPreset>()
  for (const c of connectors ?? []) {
    if (!isObject(c.inbound)) continue
    for (const [name, raw] of Object.entries(c.inbound)) {
      if (!AUTOMATION_NAME_PATTERN.test(name) || out.has(name)) continue
      const preset = parsePreset(c.id, name, raw)
      if (preset) out.set(name, preset)
    }
  }
  return out
}

/** The 400 an unknown integration answers: it names the two fixes (D23). */
export const integrationUnknown = (name: string): ApiError =>
  new ApiError(
    400,
    'integration_unknown',
    `no installed connector offers the integration "${name}": install the connector that provides it, or give the endpoint's verify fields yourself`,
  )

/** How a preset verifies, for `schema.get`: its data scheme's name, or `callback`. */
export const verifyKind = (p: InboundPreset): 'callback' | PresetScheme['scheme'] => p.data?.scheme ?? 'callback'

/** The columns an endpoint made from a preset stores: the scheme (`integration` for a callback, `none` for an unsigned endpoint) and every field of it, the ones the scheme does not use null. */
export interface PresetColumns {
  scheme: PresetScheme['scheme'] | 'integration' | 'none'
  signature_header: string | null
  signature_encoding: 'hex' | 'base64' | null
  signature_prefix: string | null
  event_id_header: string | null
  event_id_field: string | null
}

/** The generic columns an endpoint made from `preset` stores (D33): the data scheme expanded, or scheme `integration` for a callback, or `none` when `signed` is false (the preset must allow it). */
export function presetColumns(preset: InboundPreset, signed: boolean | undefined): PresetColumns {
  const eventId = {
    event_id_header: preset.eventId && 'header' in preset.eventId ? preset.eventId.header : null,
    event_id_field: preset.eventId && 'field' in preset.eventId ? preset.eventId.field : null,
  }
  if (signed === false) {
    if (!preset.unsigned)
      throw new ApiError(
        400,
        'validation_error',
        `the integration "${preset.integration}" is always signed: signed: false is not allowed for it`,
      )
    return { scheme: 'none', signature_header: null, signature_encoding: null, signature_prefix: null, ...eventId }
  }
  if (preset.data) return { ...preset.data, ...eventId }
  return { scheme: 'integration', signature_header: null, signature_encoding: null, signature_prefix: null, ...eventId }
}

/** The budget of a verify callback. */
export const VERIFY_BUDGET_MS = 1000

/** The outcome of a callback: `true`, `false`, or how it failed (never a message: an error's text may carry a secret or a body). */
export type VerifyOutcome = { ok: true } | { ok: false; why: 'false' | 'timeout' | `threw ${string}` }

/**
 * Runs the preset's callback under its budget with a timer race: a callback ignores an `AbortSignal`, so a callback that answers after the timeout changes nothing (its answer is dropped and its rejection handled).
 */
export async function runVerify(
  preset: InboundPreset,
  input: VerifyInput,
  budgetMs = VERIFY_BUDGET_MS,
): Promise<VerifyOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const call = Promise.resolve().then(() => preset.verify!(input))
    call.catch(() => undefined)
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), budgetMs)
    })
    const answer = await Promise.race([call, timeout])
    if (answer === 'timeout') return { ok: false, why: 'timeout' }
    return answer === true ? { ok: true } : { ok: false, why: 'false' }
  } catch (err) {
    return { ok: false, why: `threw ${err instanceof Error ? err.name : 'error'}` }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
