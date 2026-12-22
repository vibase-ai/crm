// What the connector's calls to Microsoft share: the Graph base URL, the token endpoint's form request and the shapes of the answers it reads (written from Microsoft's published references, see `fixtures.ts`).
import { loginUrl } from './authorize.js'

export const GRAPH_BASE = 'https://graph.microsoft.com/v1.0'

export type Fetch = typeof fetch
export const defaultFetch: Fetch = (...args) => globalThis.fetch(...args)

export interface TokenAnswer {
  ok: boolean
  status: number
  /** The token endpoint's `error` code on a refusal. */
  error?: string
  access_token?: string
  refresh_token?: string
  scope?: string
  expires_in?: number
}

/** POSTs a form to the tenant's token endpoint and reads the answer as data: never throws on a refusal, never carries the response body further than the fields above. */
export async function tokenRequest(doFetch: Fetch, tenant: string, form: Record<string, string>): Promise<TokenAnswer> {
  let res: Response
  try {
    res = await doFetch(loginUrl(tenant, 'token'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    })
  } catch {
    return { ok: false, status: 0 }
  }
  let body: Record<string, unknown> = {}
  try {
    const parsed: unknown = await res.json()
    if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>
  } catch {
    // an answer that is not JSON is read as having no fields
  }
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
  const answer: TokenAnswer = { ok: res.ok, status: res.status }
  if (!res.ok) {
    const error = str(body.error)
    if (error) answer.error = error
    return answer
  }
  const access = str(body.access_token)
  const refresh = str(body.refresh_token)
  const scope = typeof body.scope === 'string' ? body.scope : undefined
  if (access) answer.access_token = access
  if (refresh) answer.refresh_token = refresh
  if (scope !== undefined) answer.scope = scope
  if (typeof body.expires_in === 'number') answer.expires_in = body.expires_in
  return answer
}

/** A Graph error body's `error.code`, or undefined. */
export async function graphErrorCode(res: Response): Promise<string | undefined> {
  try {
    const body: unknown = await res.clone().json()
    const code = (body as { error?: { code?: unknown } } | null)?.error?.code
    return typeof code === 'string' ? code : undefined
  } catch {
    return undefined
  }
}

/** A link Graph gave (a next or delta link) that names another host or API version: never followed, so a token is never sent anywhere else. */
export class ForeignLinkError extends Error {
  override name = 'ForeignLinkError'
  constructor() {
    super('a Graph link names another host')
  }
}

/** The path (and query) after `/v1.0` of one of Graph's absolute links, for `graph.request`; a link to any other host or version is refused. */
export function graphPath(link: string): string {
  if (!link.startsWith(`${GRAPH_BASE}/`)) throw new ForeignLinkError()
  return link.slice(GRAPH_BASE.length)
}

/** `Retry-After` as seconds (an integer, or an HTTP date), clamped to an hour; null when absent or unreadable. */
export function retryAfterSeconds(res: Response, now: number = Date.now()): number | null {
  const v = res.headers.get('retry-after')?.trim()
  if (!v) return null
  const seconds = /^\d+$/.test(v) ? Number(v) : (Date.parse(v) - now) / 1000
  if (!Number.isFinite(seconds)) return null
  return Math.min(3600, Math.max(1, Math.ceil(seconds)))
}
