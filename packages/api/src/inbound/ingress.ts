import {
  CommitOutcomeUnknown,
  defineOperation,
  execute,
  readMaybe,
  selectColumns,
  unit,
  UnitDriftError,
  type StorageBinding,
  type StorageIdentity,
} from '@vibase/storage'
import { openToken } from '../connections/credentials.js'
import type { InstalledConnector } from '../connections/installed.js'
import { ApiError } from '../errors.js'
import type { RateLimiter } from '../forms/ingress.js'
import type { ObjectStore } from '../objects/store.js'
import { ScopeSet } from '../scopes.js'
import type { PreparedEnv } from '../storage/definition.js'
import { keyBytes } from '../webhooks/signing.js'
import type { InboundSecretsPort } from './port.js'
import { installedPresets, runVerify, VERIFY_BUDGET_MS, type InboundPreset } from './presets.js'
import { receiptKeys, recordReceiptOperation, type ReceiptInput } from './receipts.js'

// [[API1096]]: the public ingress of the inbound webhooks, `POST /in/<public_id>` ([[API1087]] D7, D8, D9, D10, D11, D15, D16, D35), as a function of a Request and injected ports. The D1 Worker routes `/in/*` to it. Never throws: every
// failure is an answer. Its order (1096.12): method, the rate limit (before the lookup, D16), the lookup, the endpoint's scheme, the media type and declared size, the body read with its cap, verification (before any parse, D8),
// the JSON parse, the event id, the two objects and then the receipt write program. D1 only, like the form ingress.

export interface InboundIngressPorts {
  binding: StorageBinding
  organizationId: string
  objects: ObjectStore
  clock: () => Date
  /** Receipt ids and the event ids of the write program: UUIDv7. */
  newId: () => string
  randomBytes: (n: number) => Uint8Array
  /** The control plane's sealed secrets ([[API1095]]); null: a signed endpoint cannot be verified (500). */
  secrets: InboundSecretsPort | null
  /** `CREDENTIALS_KEY` and its version; null: a secret on record cannot be opened (500). */
  key: { bytes: Uint8Array; version: number } | null
  /** `INBOUND_LIMITER`: absent means skipped (D16). */
  limiter?: RateLimiter | undefined
  /** One line per outcome, tagged `[inbound:<name>]` or `[inbound]`: never a body, a header value or a secret. */
  log?: (line: string) => void
  /** [[API1093]] D33: the installed connectors, whose presets an endpoint of scheme `integration` verifies by. Absent: none installed, so such an endpoint answers 503. */
  connectors?: readonly InstalledConnector[]
  /** The budget of a verify callback in milliseconds (D33: one second); tests only. */
  verifyBudgetMs?: number
}

export const MAX_BODY_BYTES = 1024 * 1024
/** The window a signed timestamp may differ from the clock by, in both directions (D8). */
export const TIMESTAMP_TOLERANCE_MS = 5 * 60_000
/** A provider event id longer than this is not an id (the unique index must stay small): the receipt is stored with none. */
export const MAX_EVENT_ID_LENGTH = 255
/** The headers a receipt never keeps (D11): the sender's credentials, whatever the letter case. */
const DROPPED_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])

/** The answers of the route (D15), `status` and `code`; the docs page of #1094 is checked against this list. */
export const INBOUND_ANSWERS: ReadonlyArray<{ status: number; code: string }> = [
  { status: 202, code: 'received' },
  { status: 200, code: 'duplicate' },
  { status: 400, code: 'invalid_body' },
  { status: 401, code: 'invalid_signature' },
  { status: 404, code: 'not_found' },
  { status: 405, code: 'method_not_allowed' },
  { status: 413, code: 'payload_too_large' },
  { status: 415, code: 'unsupported_media_type' },
  { status: 429, code: 'rate_limited' },
  { status: 500, code: 'internal_error' },
  { status: 503, code: 'integration_unavailable' },
]

interface Endpoint {
  id: string
  name: string
  scheme: string
  integration: string | null
  signature_header: string | null
  signature_encoding: 'hex' | 'base64' | null
  signature_prefix: string | null
  event_id_header: string | null
  event_id_field: string | null
}

const reply = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const refusal = (err: ApiError, headers: Record<string, string> = {}): Response =>
  reply(err.status, err.toBody(), headers)
const internal = () =>
  reply(500, { error: { code: 'internal_error', message: 'the delivery could not be recorded; try again' } })

/** The media type of a Content-Type header, lowercase, or null. */
const mediaTypeOf = (header: string | null): string | null => header?.split(';')[0]?.trim().toLowerCase() || null
const isJsonType = (media: string): boolean =>
  media === 'application/json' || /^application\/[^/;\s]+\+json$/.test(media)
const isAccepted = (media: string): boolean =>
  isJsonType(media) || media === 'application/x-www-form-urlencoded' || media === 'text/plain'

/** Reads the body, stopping at the first byte over the cap (the declared length can lie both ways). */
async function readCapped(request: Request): Promise<Uint8Array> {
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new ApiError(413, 'payload_too_large', `the body is at most ${MAX_BODY_BYTES} bytes`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

// ---- D8: the data schemes, over the raw bytes ----------------------------------------------------------------------

const enc = new TextEncoder()
const concat = (head: string, body: Uint8Array): Uint8Array => {
  const h = enc.encode(head)
  const out = new Uint8Array(h.byteLength + body.byteLength)
  out.set(h, 0)
  out.set(body, h.byteLength)
  return out
}
const hexToBytes = (text: string): Uint8Array | null =>
  /^(?:[0-9a-fA-F]{2})+$/.test(text) ? Uint8Array.from(text.match(/../g)!, (b) => Number.parseInt(b, 16)) : null
const base64ToBytes = (text: string): Uint8Array | null => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) return null
  try {
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

/** Constant-time: `crypto.subtle.verify` compares the HMAC without branching on the signature's bytes. */
async function matches(key: Uint8Array, signature: Uint8Array | null, data: Uint8Array): Promise<boolean> {
  if (signature === null) return false
  const k = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'verify',
  ])
  return crypto.subtle.verify('HMAC', k, signature as BufferSource, data as BufferSource)
}

const inTolerance = (seconds: string, now: Date): boolean =>
  /^\d{1,12}$/.test(seconds) && Math.abs(now.getTime() - Number(seconds) * 1000) <= TIMESTAMP_TOLERANCE_MS

/** Whether the request carries a valid signature under one of `secrets` (the newest first, then the one before it within its 24 hours). */
async function verifies(
  endpoint: Endpoint,
  headers: Headers,
  body: Uint8Array,
  secrets: readonly string[],
  now: Date,
): Promise<boolean> {
  switch (endpoint.scheme) {
    case 'hmac': {
      const value = endpoint.signature_header ? headers.get(endpoint.signature_header) : null
      if (value === null) return false
      const prefix = endpoint.signature_prefix ?? ''
      if (!value.startsWith(prefix)) return false
      const text = value.slice(prefix.length)
      const signature = endpoint.signature_encoding === 'base64' ? base64ToBytes(text) : hexToBytes(text)
      for (const secret of secrets) if (await matches(enc.encode(secret), signature, body)) return true
      return false
    }
    case 'hmac_timestamped': {
      const value = endpoint.signature_header ? headers.get(endpoint.signature_header) : null
      if (value === null) return false
      let t: string | null = null
      const signatures: Uint8Array[] = []
      for (const part of value.split(',')) {
        const eq = part.indexOf('=')
        if (eq < 0) continue
        const name = part.slice(0, eq).trim()
        const v = part.slice(eq + 1).trim()
        if (name === 't' && t === null) t = v
        else if (name === 'v1') {
          const bytes = hexToBytes(v)
          if (bytes) signatures.push(bytes)
        }
      }
      if (t === null || !inTolerance(t, now) || signatures.length === 0) return false
      const data = concat(`${t}.`, body)
      for (const secret of secrets)
        for (const signature of signatures) if (await matches(enc.encode(secret), signature, data)) return true
      return false
    }
    case 'standard_webhooks': {
      const id = headers.get('webhook-id')
      const timestamp = headers.get('webhook-timestamp')
      const header = headers.get('webhook-signature')
      if (id === null || timestamp === null || header === null || !inTolerance(timestamp, now)) return false
      const signatures: Uint8Array[] = []
      for (const entry of header.split(' ')) {
        const comma = entry.indexOf(',')
        if (comma < 0 || entry.slice(0, comma) !== 'v1') continue
        const bytes = base64ToBytes(entry.slice(comma + 1))
        if (bytes) signatures.push(bytes)
      }
      if (signatures.length === 0) return false
      const data = concat(`${id}.${timestamp}.`, body)
      for (const secret of secrets) {
        let key: Uint8Array
        try {
          key = keyBytes(secret)
        } catch {
          continue
        }
        for (const signature of signatures) if (await matches(key, signature, data)) return true
      }
      return false
    }
    default:
      return false
  }
}

// ---- D9: the event id -------------------------------------------------------------------------------------------

/** What the endpoint declares as the source of the provider's event id: its header, its body field, or `webhook-id` for standard_webhooks. */
const eventIdSource = (e: Endpoint): { header: string } | { field: string } | null =>
  e.event_id_header
    ? { header: e.event_id_header }
    : e.event_id_field
      ? { field: e.event_id_field }
      : e.scheme === 'standard_webhooks'
        ? { header: 'webhook-id' }
        : null

function fieldOf(doc: unknown, path: string): string | null {
  let at: unknown = doc
  for (const segment of path.split('.')) {
    if (at === null || typeof at !== 'object' || Array.isArray(at)) return null
    at = (at as Record<string, unknown>)[segment]
  }
  if (typeof at === 'string') return at === '' ? null : at
  return typeof at === 'number' && Number.isSafeInteger(at) ? String(at) : null
}

// ---- the lookup (D15, D35) ------------------------------------------------------------------------------------------

async function lookup(ports: InboundIngressPorts, publicId: string, now: Date): Promise<Endpoint | null> {
  const at = now.toISOString()
  const identity: StorageIdentity = { kind: 'internal', organizationId: ports.organizationId }
  const out = await execute(
    ports.binding,
    identity,
    defineOperation<Endpoint | null>({
      name: 'inbound.ingress_read',
      mutates: false,
      reads: (qc) => ({
        endpoint: readMaybe(
          selectColumns(qc, 'inbound_endpoints', [
            'id',
            'name',
            'scheme',
            'integration',
            'signature_header',
            'signature_encoding',
            'signature_prefix',
            'event_id_header',
            'event_id_field',
          ])
            .where('deleted_at', 'is', null)
            // The live id, or the previous one while its date is in the future (D35).
            .where((eb) =>
              eb.or([
                eb('public_id', '=', publicId),
                eb.and([eb('previous_public_id', '=', publicId), eb('previous_public_id_until', '>', at as never)]),
              ]),
            ),
        ),
      }),
      build: (found) =>
        unit({
          steps: [],
          events: [],
          decode: () => {
            const row = found.maybe('endpoint')
            if (!row) return null
            const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v))
            return {
              id: String(row.id),
              name: String(row.name),
              scheme: String(row.scheme),
              integration: text(row.integration),
              signature_header: text(row.signature_header),
              signature_encoding: text(row.signature_encoding) as Endpoint['signature_encoding'],
              signature_prefix: text(row.signature_prefix),
              event_id_header: text(row.event_id_header),
              event_id_field: text(row.event_id_field),
            }
          },
        }),
    }),
  )
  return out.value
}

// ---- the handler -------------------------------------------------------------------------------------------------

/** D18's "retried once" for the form capture is two attempts; the receipt write has the same drift to ride out (the endpoint is read in its plan). */
const ATTEMPTS = 2

/**
 * Answers `POST /in/<public_id>` ([[API1087]] D15). Never throws.
 */
export async function handleInboundIngress(
  ports: InboundIngressPorts,
  request: Request,
  { publicId }: { publicId: string },
): Promise<Response> {
  let tag = '[inbound]'
  const say = (status: number, code: string, detail = '') =>
    ports.log?.(`${tag} ${status} ${code}${detail === '' ? '' : ` ${detail}`}`)
  const answer = (err: ApiError, headers: Record<string, string> = {}, detail = ''): Response => {
    say(err.status, err.code, detail)
    return refusal(err, headers)
  }
  const failed = (err: unknown, where: string): Response => {
    say(500, 'internal_error', `${where} ${err instanceof Error ? err.name : 'error'}`)
    return internal()
  }
  try {
    // 1. Method. No CORS headers on any answer: a provider is a server, not a browser (D15).
    if (request.method !== 'POST')
      return answer(new ApiError(405, 'method_not_allowed', 'POST is the only method'), { allow: 'POST' })

    // 2. The rate limit, keyed by the public id, before any database read (D16): an unknown id counts too.
    if (ports.limiter) {
      let ok = true
      try {
        ok = (await ports.limiter.limit({ key: publicId })).success
      } catch (err) {
        // A limiter outage is not a reason to refuse (as CHN429 P2): logged, and the request proceeds.
        ports.log?.(`${tag} rate_limiter_failed ${err instanceof Error ? err.name : 'error'}`)
      }
      if (!ok)
        return answer(new ApiError(429, 'rate_limited', 'too many requests; try again shortly'), {
          'retry-after': '60',
        })
    }

    // 3. The endpoint: unknown, deleted and an expired previous id are one answer.
    const now = ports.clock()
    let endpoint: Endpoint | null
    try {
      endpoint = await lookup(ports, publicId, now)
    } catch (err) {
      return failed(err, 'lookup')
    }
    if (endpoint === null) return answer(new ApiError(404, 'not_found', 'not found'))
    tag = `[inbound:${endpoint.name}]`

    // 4. An endpoint that verifies by a connector's callback needs the connector installed (D33): the fault is the instance's, not the sender's, so the provider retries (503, nothing written).
    let preset: InboundPreset | null = null
    if (endpoint.scheme === 'integration') {
      preset = endpoint.integration ? (installedPresets(ports.connectors).get(endpoint.integration) ?? null) : null
      if (preset === null || preset.verify === null)
        return answer(
          new ApiError(503, 'integration_unavailable', 'the integration for this endpoint is not installed'),
          {},
          `integration ${endpoint.integration ?? '(none)'} not installed`,
        )
    }

    // 5. Media type and declared size, then the body with its cap.
    const contentType = request.headers.get('content-type') ?? ''
    const media = mediaTypeOf(contentType)
    if (media === null || !isAccepted(media))
      return answer(new ApiError(415, 'unsupported_media_type', 'send JSON, form-urlencoded or plain text'))
    const declared = Number(request.headers.get('content-length'))
    if (request.headers.has('content-length') && Number.isFinite(declared) && declared > MAX_BODY_BYTES)
      return answer(new ApiError(413, 'payload_too_large', `the body is at most ${MAX_BODY_BYTES} bytes`))
    let bytes: Uint8Array
    try {
      bytes = await readCapped(request)
    } catch (err) {
      if (err instanceof ApiError) return answer(err)
      return failed(err, 'read')
    }

    // 6. Verification, over the raw bytes and before any parse (D8). `none` verifies nothing (D35).
    let verified = false
    if (endpoint.scheme !== 'none') {
      let secrets: string[]
      try {
        if (!ports.secrets) throw new Error('no secret store')
        const stored = await ports.secrets.verification({ endpointId: endpoint.id, now: now.toISOString() })
        // No secret on record: nothing can verify the request (D5).
        if (stored.length === 0) return answer(new ApiError(401, 'invalid_signature', 'invalid signature'))
        if (!ports.key) throw new Error('no credentials key')
        const key = ports.key.bytes
        secrets = await Promise.all(stored.map((s) => openToken(key, s.sealed)))
      } catch (err) {
        // The deployment cannot read the secret (no or a wrong CREDENTIALS_KEY, the control plane down): the provider retries (1096.3).
        return failed(err, 'secret')
      }
      if (preset !== null) {
        // The callback runs here, after the capped body read and before any parse, so a 413 or 415 never reaches connector code. The request's headers go in as received (1093.6); the outcome is logged by connector, integration and how it failed, never by a message.
        const outcome = await runVerify(
          preset,
          { body: bytes, headers: request.headers, secrets },
          ports.verifyBudgetMs ?? VERIFY_BUDGET_MS,
        )
        if (!outcome.ok)
          return answer(
            new ApiError(401, 'invalid_signature', 'invalid signature'),
            {},
            `integration ${preset.connector}/${preset.integration} ${outcome.why}`,
          )
      } else if (!(await verifies(endpoint, request.headers, bytes, secrets, now)))
        return answer(new ApiError(401, 'invalid_signature', 'invalid signature'))
      verified = true
    }

    // 7. JSON that does not parse is refused (D15); the parsed document is where a field event id is read.
    let doc: unknown
    let parsed = false
    if (isJsonType(media)) {
      try {
        doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
        parsed = true
      } catch {
        return answer(new ApiError(400, 'invalid_body', 'the body is not valid JSON'))
      }
    }

    // 8. The provider's event id (D9). A declared source the request lacks is stored with no id, and a line says so (1096.4).
    let providerEventId: string | null = null
    const source = eventIdSource(endpoint)
    if (source) {
      const found = 'header' in source ? request.headers.get(source.header) : parsed ? fieldOf(doc, source.field) : null
      if (found !== null && found !== '' && found.length <= MAX_EVENT_ID_LENGTH) providerEventId = found
      else
        ports.log?.(
          `${tag} event_id_missing ${'header' in source ? `header ${source.header}` : `field ${source.field}`}`,
        )
    }

    // 9. The two objects, then the write program as the endpoint's agent (D10, invariant 6).
    const id = ports.newId()
    const keys = receiptKeys(ports.organizationId, endpoint.id, id)
    const kept: Record<string, string> = {}
    request.headers.forEach((value, name) => {
      if (!DROPPED_HEADERS.has(name.toLowerCase())) kept[name] = value
    })
    const cleanup = async () => {
      try {
        await ports.objects.delete([keys.body, keys.headers])
      } catch {
        // best effort: the objects are unreferenced, and the original outcome is the one that matters
      }
    }
    let outcome: Awaited<ReturnType<typeof record>>
    try {
      await ports.objects.put(keys.body, bytes, { contentType })
      await ports.objects.put(keys.headers, JSON.stringify(kept), { contentType: 'application/json' })
      outcome = await record(ports, endpoint, {
        id,
        verified,
        providerEventId,
        contentType,
        sizeBytes: bytes.byteLength,
        storageKey: keys.prefix,
      })
    } catch (err) {
      // A commit of unknown outcome keeps the objects: the row may have landed.
      if (!(err instanceof CommitOutcomeUnknown)) await cleanup()
      // A delete racing the request: the write program's own refusal is the same answer as an unknown id (D35).
      if (err instanceof ApiError && err.status === 404) return answer(new ApiError(404, 'not_found', 'not found'))
      return failed(err, 'record')
    }
    if (outcome.duplicate) {
      await cleanup()
      say(200, 'duplicate')
      return reply(200, { duplicate: true })
    }
    say(202, 'received')
    return reply(202, { id })
  } catch (err) {
    return failed(err, 'ingress')
  }
}

async function record(ports: InboundIngressPorts, endpoint: Endpoint, input: Omit<ReceiptInput, 'endpointId'>) {
  const identity: StorageIdentity = { kind: 'tenant', actorId: endpoint.id, organizationId: ports.organizationId }
  for (let attempt = 1; ; attempt++) {
    const env: PreparedEnv = {
      actor: { id: endpoint.id, kind: 'agent' },
      organizationId: ports.organizationId,
      scopes: ScopeSet.parse([]),
      now: ports.clock(),
      newId: ports.newId,
      randomBytes: ports.randomBytes,
    }
    try {
      return (
        await execute(ports.binding, identity, recordReceiptOperation(env, { ...input, endpointId: endpoint.id }))
      ).value
    } catch (err) {
      if (err instanceof UnitDriftError && attempt < ATTEMPTS) continue
      throw err
    }
  }
}
