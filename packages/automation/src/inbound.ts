// `inbound()` and the verify builders ([[API1087]] D1, D2, D8): plain data an automation's `on` holds to start on an inbound endpoint. `@vibase/automation` knows no provider: an `integration` name is passed through and resolved by the
// connectors the instance has installed, and the deploy writes what the file declares. Every shape is validated here (a hand-written entry again by `defineAutomation`), naming the field.

/** The name rule of an endpoint and of an integration: the automation name pattern (`AUTOMATION_NAME_PATTERN` in `@vibase/api`, which a test of the server's holds equal to this one). */
const NAME = /^[a-z][a-z0-9-]{0,39}$/
const HEADER = /^[A-Za-z0-9_-]{1,100}$/
const PREFIX = /^[\x20-\x7e]{1,100}$/
const EVENT_ID_PATH = /^[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64}){0,2}$/

/** What a signature check is, as the endpoint stores it (the generic fields of `inbound_endpoints.create`). */
export interface InboundVerify {
  readonly scheme: 'hmac' | 'hmac_timestamped' | 'standard_webhooks' | 'none'
  readonly signature_header?: string
  readonly signature_encoding?: 'hex' | 'base64'
  readonly signature_prefix?: string
}
/** Where the provider's event id is: a request header or a JSON path of the body. */
export type InboundEventId = { readonly event_id_header: string } | { readonly event_id_field: string }

/** One `inbound()` entry: plain data. `{ name }` references an endpoint; `integration` (with `signed`) or the generic fields declare it. */
export interface InboundEntry {
  readonly name: string
  readonly integration?: string
  readonly signed?: boolean
  readonly scheme?: InboundVerify['scheme']
  readonly signature_header?: string
  readonly signature_encoding?: 'hex' | 'base64'
  readonly signature_prefix?: string
  readonly event_id_header?: string
  readonly event_id_field?: string
}

export type InboundOptions =
  | { readonly integration: string; readonly signed?: boolean; readonly verify?: never; readonly eventId?: never }
  | {
      readonly verify: InboundVerify
      readonly eventId?: InboundEventId
      readonly integration?: never
      readonly signed?: never
    }

/** The wire names of an entry's fields, in the order the endpoint stores them. */
const FIELDS = [
  'name',
  'integration',
  'signed',
  'scheme',
  'signature_header',
  'signature_encoding',
  'signature_prefix',
  'event_id_header',
  'event_id_field',
] as const

/**
 * Checks one entry and throws `<where> <field> <problem>`; `where` names what is being built (`inbound:`, or `defineAutomation: on[1]`). Returns the entry as plain frozen data, only the keys it holds.
 */
export function checkEntry(entry: unknown, where: string): InboundEntry {
  const fail = (field: string, problem: string): never => {
    throw new Error(`${where} ${field} ${problem}`)
  }
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return fail('entry', 'must be an object')
  const e = entry as Record<string, unknown>
  for (const key of Object.keys(e))
    if (!(FIELDS as readonly string[]).includes(key)) fail(key, 'is not a field of an inbound() entry')
  if (typeof e.name !== 'string' || !NAME.test(e.name))
    fail('name', 'must be a lower-case letter, then lower-case letters, digits and hyphens, at most 40 characters')
  const given = (k: string) => e[k] !== undefined
  if (given('integration') && (typeof e.integration !== 'string' || !NAME.test(e.integration)))
    fail(
      'integration',
      'must be a lower-case letter, then lower-case letters, digits and hyphens, at most 40 characters',
    )
  if (given('signed') && typeof e.signed !== 'boolean') fail('signed', 'must be true or false')
  if (given('signed') && !given('integration'))
    fail('signed', 'is for an integration only: give integration, or choose verify: none()')
  const generic = [
    'scheme',
    'signature_header',
    'signature_encoding',
    'signature_prefix',
    'event_id_header',
    'event_id_field',
  ]
  if (given('integration')) {
    const clash = generic.find(given)
    if (clash !== undefined)
      fail(
        'verify',
        `cannot be given with integration (${clash}): the integration brings its own verification and event id`,
      )
  }
  if (given('scheme')) {
    if (!['hmac', 'hmac_timestamped', 'standard_webhooks', 'none'].includes(e.scheme as string))
      fail('scheme', 'must be hmac, hmac_timestamped, standard_webhooks or none')
    const need = (k: string) => {
      if (!given(k)) fail(k, `is required for scheme ${e.scheme}`)
    }
    const forbid = (k: string) => {
      if (given(k)) fail(k, `is not used by scheme ${e.scheme}`)
    }
    if (e.scheme === 'hmac') {
      need('signature_header')
      need('signature_encoding')
    } else if (e.scheme === 'hmac_timestamped') {
      need('signature_header')
      forbid('signature_encoding')
      forbid('signature_prefix')
    } else {
      forbid('signature_header')
      forbid('signature_encoding')
      forbid('signature_prefix')
    }
  } else
    for (const k of ['signature_header', 'signature_encoding', 'signature_prefix'])
      if (given(k)) fail(k, 'needs a scheme: give verify')
  if (given('signature_header') && (typeof e.signature_header !== 'string' || !HEADER.test(e.signature_header)))
    fail('signature_header', 'must be a header name: 1 to 100 letters, digits, - and _')
  if (given('signature_encoding') && e.signature_encoding !== 'hex' && e.signature_encoding !== 'base64')
    fail('signature_encoding', 'must be hex or base64')
  if (given('signature_prefix') && (typeof e.signature_prefix !== 'string' || !PREFIX.test(e.signature_prefix)))
    fail('signature_prefix', 'must be 1 to 100 printable ASCII characters')
  if (given('event_id_header') && (typeof e.event_id_header !== 'string' || !HEADER.test(e.event_id_header)))
    fail('event_id_header', 'must be a header name: 1 to 100 letters, digits, - and _')
  if (given('event_id_field') && (typeof e.event_id_field !== 'string' || !EVENT_ID_PATH.test(e.event_id_field)))
    fail('event_id_field', 'must be a JSON path of 1 to 3 dotted segments of letters, digits, - and _')
  if (given('event_id_header') && given('event_id_field')) fail('eventId', 'names both a header and a field: give one')
  const out: Record<string, unknown> = {}
  for (const key of FIELDS) if (e[key] !== undefined) out[key] = e[key]
  return Object.freeze(out) as unknown as InboundEntry
}

const refuse = (builder: string, field: string, problem: string): never => {
  throw new Error(`${builder}: ${field} ${problem}`)
}

/** `hmac({ header, encoding, prefix? })`: one header carries the HMAC-SHA256 of the body (GitHub: `X-Hub-Signature-256`, hex, prefix `sha256=`). */
export function hmac(o: { header: string; encoding: 'hex' | 'base64'; prefix?: string }): InboundVerify {
  if (typeof o.header !== 'string' || !HEADER.test(o.header))
    refuse('hmac', 'header', 'must be a header name: 1 to 100 letters, digits, - and _')
  if (o.encoding !== 'hex' && o.encoding !== 'base64') refuse('hmac', 'encoding', 'must be hex or base64')
  if (o.prefix !== undefined && (typeof o.prefix !== 'string' || !PREFIX.test(o.prefix)))
    refuse('hmac', 'prefix', 'must be 1 to 100 printable ASCII characters')
  return Object.freeze({
    scheme: 'hmac' as const,
    signature_header: o.header,
    signature_encoding: o.encoding,
    ...(o.prefix === undefined ? {} : { signature_prefix: o.prefix }),
  })
}

/** `hmacTimestamped({ header })`: a `t=…,v1=…` header over the timestamp and the body (Stripe: `Stripe-Signature`). */
export function hmacTimestamped(o: { header: string }): InboundVerify {
  if (typeof o.header !== 'string' || !HEADER.test(o.header))
    refuse('hmacTimestamped', 'header', 'must be a header name: 1 to 100 letters, digits, - and _')
  return Object.freeze({ scheme: 'hmac_timestamped' as const, signature_header: o.header })
}

/** `standardWebhooks()`: the Standard Webhooks headers (Svix, Clerk, Resend). */
export const standardWebhooks = (): InboundVerify => Object.freeze({ scheme: 'standard_webhooks' as const })

/** `none()`: no check; the 128-bit URL is the credential, and each receipt records `verified: false`. */
export const none = (): InboundVerify => Object.freeze({ scheme: 'none' as const })

/** `eventId({ header })` or `eventId({ field })`: where the provider puts its event id, which a retry repeats. */
export function eventId(o: { header: string } | { field: string }): InboundEventId {
  const e = o as { header?: unknown; field?: unknown }
  if (e.header !== undefined && e.field !== undefined)
    refuse('eventId', 'header', 'and field cannot both be given: name one place')
  if (e.header !== undefined) {
    if (typeof e.header !== 'string' || !HEADER.test(e.header))
      refuse('eventId', 'header', 'must be a header name: 1 to 100 letters, digits, - and _')
    return Object.freeze({ event_id_header: e.header as string })
  }
  if (typeof e.field !== 'string' || !EVENT_ID_PATH.test(e.field))
    refuse('eventId', 'field', 'must be a JSON path of 1 to 3 dotted segments of letters, digits, - and _')
  return Object.freeze({ event_id_field: e.field as string })
}

/**
 * `inbound(name)` references the endpoint of that name (it must exist, or another automation declares it); `inbound(name, { integration })` and `inbound(name, { verify, eventId? })` declare it,
 * and the deploy creates it or makes it match, the code winning. Put the entries in an automation's `on`.
 */
export function inbound(name: string, options?: InboundOptions): InboundEntry {
  const o = (options ?? {}) as {
    integration?: unknown
    signed?: unknown
    verify?: InboundVerify
    eventId?: InboundEventId
  }
  if (o.verify !== undefined && o.integration !== undefined)
    refuse('inbound', 'verify', 'cannot be given with integration: the integration brings its own verification')
  if (o.eventId !== undefined && o.integration !== undefined)
    refuse('inbound', 'eventId', 'cannot be given with integration: the integration brings its own event id')
  if (o.signed !== undefined && o.integration === undefined)
    refuse('inbound', 'signed', 'is for an integration only: give integration, or choose verify: none()')
  if (o.eventId !== undefined && o.verify === undefined)
    refuse('inbound', 'eventId', 'needs verify: choose how the request is checked (none() for no check)')
  return checkEntry(
    {
      name,
      ...(o.integration === undefined ? {} : { integration: o.integration }),
      ...(o.signed === undefined ? {} : { signed: o.signed }),
      ...(o.verify ?? {}),
      ...(o.eventId ?? {}),
    },
    'inbound:',
  )
}
