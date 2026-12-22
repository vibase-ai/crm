// The Zernio v2 API as this connector uses it (CHN213 D12, D14, D16, D17): calls go to `https://api.zernio.com/v2` with the workspace's key as a bearer token. Nothing here puts the key in a returned value, a message or a log line.

export const API_BASE = 'https://api.zernio.com/v2'
/** Relative attachment URLs (`/api/v1/whatsapp/media/...`, CHN212 E6) are on this host, not under `/v2`. */
export const API_ORIGIN = 'https://api.zernio.com'
const TIMEOUT_MS = 20_000

export type ZernioJson = Record<string, unknown>
export const isRecord = (v: unknown): v is ZernioJson => typeof v === 'object' && v !== null && !Array.isArray(v)

/** What a call to Zernio came to: a response (any status) or the network's failure (no answer, a timeout). */
export type ZernioResult =
  | { kind: 'response'; status: number; body: unknown; retryAfterMs?: number }
  | { kind: 'network' }

/** Zernio refused the workspace's key (a `401`): the connection needs the owner (CHN1126 1126.6). A name only: no message, no key. */
export class KeyRejectedError extends Error {
  override name = 'KeyRejectedError'
  constructor() {
    super('zernio_key_rejected')
  }
}

/** `Retry-After` is seconds or an HTTP date; the wait in milliseconds, or undefined when there is none to read. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (header === null || header.trim() === '') return undefined
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}

/** One JSON call with the key. A non-JSON body is `null`. */
export async function callZernio(
  key: string,
  method: 'GET' | 'POST',
  path: string,
  options: { query?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {},
): Promise<ZernioResult> {
  const url = new URL(`${API_BASE}${path}`)
  for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v)
  try {
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json',
        ...(options.json === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      ...(options.json === undefined ? {} : { body: JSON.stringify(options.json) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    const wait = retryAfterMs(res.headers.get('retry-after'))
    return { kind: 'response', status: res.status, body, ...(wait === undefined ? {} : { retryAfterMs: wait }) }
  } catch {
    return { kind: 'network' }
  }
}

/** Zernio's error code (`error.code`), when the body has one. */
export function errorCodeOf(body: unknown): string | undefined {
  if (!isRecord(body) || !isRecord(body.error)) return undefined
  const code = body.error.code
  return typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code) ? code : undefined
}

/** Digits only: a phone number as Zernio and people write it (`+1 415-555-0100`, `14155550100`) compared as one. */
export const digitsOf = (value: string): string => value.replace(/\D/g, '')

/** `+<digits>` for a plausible phone number (7 to 15 digits), else null. */
export function e164Of(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const d = digitsOf(value)
  return d.length >= 7 && d.length <= 15 ? `+${d}` : null
}

/**
 * Fetches an attachment's bytes (CHN212 E6). The key goes only to Zernio's own host: a relative URL is Zernio's, an absolute URL on `zernio.com` too, and any other absolute URL (a message we sent, a media link
 * as supplied) is fetched with no credential. `null` for a refusal that will not change (a `4xx`); throws `KeyRejectedError` for a `401` from Zernio's own host; throws for a failure a redelivery may fix (no answer, `5xx`, `429`).
 */
export async function fetchAttachment(
  key: string,
  url: string,
): Promise<{ bytes: Uint8Array; mimeType: string | null } | null> {
  const target = new URL(url, API_ORIGIN)
  const ours = target.hostname === 'zernio.com' || target.hostname.endsWith('.zernio.com')
  if (target.protocol !== 'https:') return null
  let res: Response
  try {
    res = await fetch(target, {
      headers: ours ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new Error('attachment_fetch_failed')
  }
  if (res.status === 401 && ours) throw new KeyRejectedError()
  if (res.status === 429 || res.status >= 500) throw new Error('attachment_fetch_failed')
  if (!res.ok) return null
  return { bytes: new Uint8Array(await res.arrayBuffer()), mimeType: res.headers.get('content-type') }
}
