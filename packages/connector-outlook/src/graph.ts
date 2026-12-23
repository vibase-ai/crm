import type { ConnectorHost } from '@vibase/connector'
import { GRAPH_BASE, defaultFetch, graphErrorCode, tokenRequest, type Fetch } from './microsoft.js'
import { tenantOf } from './settings.js'

// [[CHN211]] D15: Graph tokens and the health of the grant. The sync and maintain Workflows (CHN1132) are its callers.
//   - an access token is got by one refresh (`grant_type=refresh_token`), cached per isolate by connection until a minute before `expires_in`;
//   - Microsoft rotates the refresh token on every refresh and keeps the old one valid; the newest is stored with `host.storeCredential` only when the stored one is over 24 hours old (`refreshed_at`), so the 90-day inactivity window
//     slides with one write a day at most;
//   - `invalid_grant` or `interaction_required` on refresh, or a `401` from Graph after a fresh token, set `reauth_required` with `microsoft_grant_invalid`; a `403` `ErrorAccessDenied` sets it with `microsoft_consent_revoked`; reconnecting restores
//     `active` (core's connect unit). A `429`, a `5xx` and a failing token endpoint change no status.

const MINUTE = 60_000
const DAY = 24 * 3_600_000

export interface GraphDeps {
  fetch?: Fetch
  now?: () => number
}
export interface Graph {
  /** An access token for the connection, by refresh, cached until a minute before it expires. */
  accessToken(host: ConnectorHost, connectionId: string): Promise<string>
  /**
   * A request to Graph (`path` after `/v1.0`) with the connection's token. The response comes back as it is, whatever its status, except the two verdicts: a dead grant or a revoked consent set the connection `reauth_required` and throw
   * `GraphError`. A `401` on a cached token refreshes once and retries before it is a verdict.
   */
  request(host: ConnectorHost, connectionId: string, path: string, init?: RequestInit): Promise<Response>
}

export type GraphErrorCode = 'microsoft_grant_invalid' | 'microsoft_consent_revoked' | 'microsoft_unavailable'
/** A request that cannot go on. The first two have set the connection `reauth_required` (a person must reconnect); `microsoft_unavailable` is the token endpoint failing for now (a retry may succeed). Its message is its code: never a token or a body. */
export class GraphError extends Error {
  override name = 'GraphError'
  constructor(
    readonly code: GraphErrorCode,
    readonly status: number,
  ) {
    super(code)
  }
}

interface Credential {
  refresh_token: string
  client_state?: string
  /** CHN1132: where Graph posts notifications; carried through a rotation by the spread. */
  notification_url?: string
  refreshed_at?: string
}
const isCredential = (v: unknown): v is Credential =>
  typeof v === 'object' && v !== null && typeof (v as Credential).refresh_token === 'string'

export function createGraph(deps: GraphDeps = {}): Graph {
  const doFetch = deps.fetch ?? defaultFetch
  const now = deps.now ?? Date.now
  /** Per connection: the access token and the instant a minute before it expires. */
  const cache = new Map<string, { token: string; until: number }>()

  async function dead(host: ConnectorHost, connectionId: string, code: GraphErrorCode, status: number): Promise<never> {
    cache.delete(connectionId)
    await host.setStatus(connectionId, 'reauth_required', code)
    throw new GraphError(code, status)
  }

  async function refresh(host: ConnectorHost, connectionId: string): Promise<string> {
    const credential = await host.credentials(connectionId)
    if (!isCredential(credential)) return dead(host, connectionId, 'microsoft_grant_invalid', 0)
    const settings = await host.settings()
    if (!settings.client_id || !settings.client_secret) throw new GraphError('microsoft_unavailable', 0)
    const answer = await tokenRequest(doFetch, tenantOf(settings), {
      client_id: settings.client_id,
      client_secret: settings.client_secret,
      refresh_token: credential.refresh_token,
      grant_type: 'refresh_token',
    })
    if (!answer.ok) {
      if (answer.error === 'invalid_grant' || answer.error === 'interaction_required')
        return dead(host, connectionId, 'microsoft_grant_invalid', answer.status)
      throw new GraphError('microsoft_unavailable', answer.status)
    }
    if (!answer.access_token) throw new GraphError('microsoft_unavailable', answer.status)
    const at = now()
    const rotated = answer.refresh_token
    const stored = Date.parse(credential.refreshed_at ?? '')
    if (rotated && rotated !== credential.refresh_token && !(at - stored < DAY))
      await host.storeCredential(connectionId, {
        ...credential,
        refresh_token: rotated,
        refreshed_at: new Date(at).toISOString(),
      })
    cache.set(connectionId, { token: answer.access_token, until: at + (answer.expires_in ?? 0) * 1000 - MINUTE })
    return answer.access_token
  }

  async function accessToken(host: ConnectorHost, connectionId: string): Promise<string> {
    const held = cache.get(connectionId)
    // A cached token was filled by a refresh through the host, which refused any connection that is not this connector's.
    if (held && now() < held.until) return held.token
    return refresh(host, connectionId)
  }

  async function send(token: string, path: string, init: RequestInit | undefined): Promise<Response> {
    const headers = new Headers(init?.headers)
    headers.set('authorization', `Bearer ${token}`)
    return doFetch(`${GRAPH_BASE}${path}`, { ...init, headers })
  }

  async function request(
    host: ConnectorHost,
    connectionId: string,
    path: string,
    init?: RequestInit,
  ): Promise<Response> {
    const cached = cache.get(connectionId) !== undefined && now() < (cache.get(connectionId)?.until ?? 0)
    let token = await accessToken(host, connectionId)
    let res = await send(token, path, init)
    if (res.status === 401 && cached) {
      // A cached token may simply have been revoked or have aged out: one refresh and one retry before it is a verdict.
      cache.delete(connectionId)
      token = await refresh(host, connectionId)
      res = await send(token, path, init)
    }
    if (res.status === 401) return dead(host, connectionId, 'microsoft_grant_invalid', 401)
    if (res.status === 403 && (await graphErrorCode(res)) === 'ErrorAccessDenied')
      return dead(host, connectionId, 'microsoft_consent_revoked', 403)
    return res
  }

  return { accessToken, request }
}

/** The package's own Graph helper: its token cache lives as long as the isolate. */
export const graph: Graph = createGraph()
