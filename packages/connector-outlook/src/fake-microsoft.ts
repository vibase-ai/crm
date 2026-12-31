// A fake Microsoft for tests (CHN1131): the identity platform's v2.0 authorize and token endpoints and the few Graph paths the connector calls, answering the documented shapes of `fixtures.ts`. `fetch` is what the connector is
// handed (or `vi.stubGlobal('fetch', …)` for the composed Worker); `consent` stands in for the person at Microsoft's consent screen. It verifies what Microsoft verifies of a confidential client: the client id and secret, the code, the
// redirect URI and the PKCE verifier, and it rotates the refresh token on every refresh, as Microsoft does.
import { graphError, meBody, tokenError, tokenSuccess } from './fixtures.js'

export interface FakeAccount {
  id: string
  mail: string | null
  userPrincipalName: string
  displayName?: string
  /** Graph's `proxyAddresses`: `SMTP:` (upper case) is the mailbox's primary address, `smtp:` an alias. */
  proxyAddresses?: string[]
}
export interface FakeMicrosoftOptions {
  clientId?: string
  clientSecret?: string
  /** Epoch milliseconds, for the fake's own clock (token lifetime is told, not enforced). */
  now?: () => number
}
export interface GraphCall {
  method: string
  path: string
  authorization: string | null
  /** The `Prefer` header as sent (CHN1132). */
  prefer: string | null
}
export interface TokenCall {
  tenant: string
  form: Record<string, string>
}
export interface GraphOverride {
  status: number
  code: string
  headers?: Record<string, string>
}

export const FAKE_CLIENT_ID = '11112222-bbbb-3333-cccc-4444dddd5555'
export const FAKE_CLIENT_SECRET = 'fake-microsoft-client-secret'

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
const s256 = async (verifier: string): Promise<string> =>
  b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

interface Issued {
  challenge: string
  redirect_uri: string
  account: FakeAccount
  scope: string
}

export function createFakeMicrosoft(options: FakeMicrosoftOptions = {}) {
  const clientId = options.clientId ?? FAKE_CLIENT_ID
  const clientSecret = options.clientSecret ?? FAKE_CLIENT_SECRET
  const codes = new Map<string, Issued>()
  /** Every refresh token ever issued, with the account and scope it stands for (Microsoft does not revoke the old one on rotation). */
  const refreshTokens = new Map<string, { account: FakeAccount; scope: string }>()
  const accessTokens = new Map<string, FakeAccount>()
  const revoked = new Set<string>()
  let n = 0
  const fake = {
    tokenCalls: [] as TokenCall[],
    graphCalls: [] as GraphCall[],
    /** What `/me/mailFolders/inbox` answers: the inbox, Graph's `MailboxNotEnabledForRESTAPI` (404), a plain 404, or a 503. */
    mailbox: 'ok' as 'ok' | 'not_enabled' | 'not_found' | 'unavailable',
    /** The scope the token endpoint reports, whatever was asked (a person may untick a permission); undefined: what was asked, each non-OIDC scope in its documented `https://graph.microsoft.com/` form. */
    reportScope: undefined as string | undefined,
    /** The token endpoint's next answers, consumed one per refresh: an error `{ error, suberror? }` or a status for a failing endpoint. */
    refreshFailures: [] as Array<{ error: string; suberror?: string } | { status: number }>,
    /** Whether a refresh issues a new refresh token (Microsoft does). */
    rotate: true,
    expiresIn: 3599,
    /** A Graph path (after /v1.0) answered with an error, e.g. a 403 `ErrorAccessDenied` or a 429. */
    graphOverrides: new Map<string, GraphOverride>(),
    /** Graph paths answered by the test: `(method, path) => Response | undefined`. */
    graphHandler: undefined as ((method: string, path: string, token: string) => Response | undefined) | undefined,
    /** CHN1132: Graph paths answered by a test with the whole request (its body and headers) and the account the token stands for: `fake-mailbox.ts` is one. */
    graphRequestHandler: undefined as
      | ((req: Request, url: URL, account: FakeAccount) => Promise<Response | undefined> | Response | undefined)
      | undefined,
    /** The access token's account is told this refresh token's: used by tests to read what a refresh issued. */
    lastRefreshToken: '',
    revokeAccess(token: string): void {
      revoked.add(token)
    },
    revokeAllAccess(): void {
      for (const t of accessTokens.keys()) revoked.add(t)
    },
    issuedAccessTokens: () => [...accessTokens.keys()],
    /** The person approves at `authorizeUrl` as `account`; answers the URL Microsoft redirects the browser to (`error` answers Microsoft's own error). */
    consent(authorizeUrl: string, account: FakeAccount, o: { error?: string; scope?: string } = {}): string {
      const u = new URL(authorizeUrl)
      const redirect = new URL(u.searchParams.get('redirect_uri')!)
      redirect.searchParams.set('state', u.searchParams.get('state')!)
      if (o.error) {
        redirect.searchParams.set('error', o.error)
        return redirect.toString()
      }
      const code = `code-${++n}`
      codes.set(code, {
        challenge: u.searchParams.get('code_challenge')!,
        redirect_uri: u.searchParams.get('redirect_uri')!,
        account,
        scope: o.scope ?? u.searchParams.get('scope') ?? '',
      })
      redirect.searchParams.set('code', code)
      return redirect.toString()
    },
    /** A refresh token for `account` as if it had been issued earlier, for tests that start from a stored credential. */
    issueRefreshToken(account: FakeAccount, scope = 'Mail.Read User.Read offline_access'): string {
      const token = `rt-${++n}`
      refreshTokens.set(token, { account, scope })
      return token
    },
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      // A request from another realm (Miniflare's outbound service hands one over) is rebuilt from its parts.
      const like = input as { url?: unknown; method?: string; headers?: HeadersInit; text?: () => Promise<string> }
      const req =
        typeof input === 'object' &&
        !(input instanceof URL) &&
        !(input instanceof Request) &&
        typeof like.url === 'string'
          ? new Request(like.url, {
              method: like.method,
              headers: new Headers(like.headers),
              ...(like.method === 'GET' || like.method === 'HEAD' || like.text === undefined
                ? {}
                : { body: await like.text() }),
              ...init,
            })
          : new Request(input as never, init)
      const url = new URL(req.url)
      const token = /^\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(url.pathname)
      if (url.host === 'login.microsoftonline.com' && token && req.method === 'POST') return handleToken(token[1]!, req)
      if (url.host === 'graph.microsoft.com' && url.pathname.startsWith('/v1.0/')) return await handleGraph(req, url)
      return json(404, { error: 'unexpected_request', url: `${url.host}${url.pathname}` })
    },
  }

  const scopeOf = (scope: string): string =>
    scope
      .split(/\s+/)
      .filter(Boolean)
      .map((s) =>
        ['offline_access', 'openid', 'profile', 'email'].includes(s) || s.startsWith('https://')
          ? s
          : `https://graph.microsoft.com/${s}`,
      )
      .join(' ')

  function issue(account: FakeAccount, scope: string): Response {
    const access = `at-${++n}`
    const refresh = fake.rotate ? `rt-${++n}` : ''
    accessTokens.set(access, account)
    if (refresh) refreshTokens.set(refresh, { account, scope })
    fake.lastRefreshToken = refresh
    return json(
      200,
      tokenSuccess({
        access,
        refresh,
        scope: fake.reportScope ?? scopeOf(scope.replace(/\boffline_access\b/, '').trim()),
        expiresIn: fake.expiresIn,
      }),
    )
  }

  async function handleToken(tenant: string, req: Request): Promise<Response> {
    const form = Object.fromEntries(new URLSearchParams(await req.text()))
    fake.tokenCalls.push({ tenant, form })
    if (form.client_id !== clientId || form.client_secret !== clientSecret)
      return json(401, tokenError('invalid_client'))
    if (form.grant_type === 'authorization_code') {
      const issued = codes.get(form.code ?? '')
      codes.delete(form.code ?? '')
      if (
        !issued ||
        issued.redirect_uri !== form.redirect_uri ||
        issued.challenge !== (await s256(form.code_verifier ?? ''))
      )
        return json(400, tokenError('invalid_grant'))
      return issue(issued.account, issued.scope)
    }
    if (form.grant_type === 'refresh_token') {
      const failure = fake.refreshFailures.shift()
      if (failure)
        return 'status' in failure
          ? json(failure.status, { error: 'temporarily_unavailable' })
          : json(400, tokenError(failure.error, failure.suberror))
      const known = refreshTokens.get(form.refresh_token ?? '')
      if (!known) return json(400, tokenError('invalid_grant'))
      return issue(known.account, known.scope)
    }
    return json(400, tokenError('invalid_request'))
  }

  async function handleGraph(req: Request, url: URL): Promise<Response> {
    const path = url.pathname.slice('/v1.0'.length) + url.search
    const authorization = req.headers.get('authorization')
    fake.graphCalls.push({ method: req.method, path, authorization, prefer: req.headers.get('prefer') })
    const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7) : ''
    const account = accessTokens.get(bearer)
    if (!account || revoked.has(bearer))
      return json(401, graphError('InvalidAuthenticationToken', 'Access token is empty or not valid.'))
    const override = fake.graphOverrides.get(url.pathname.slice('/v1.0'.length))
    if (override) return json(override.status, graphError(override.code), override.headers)
    const handled = fake.graphHandler?.(req.method, path, bearer)
    if (handled) return handled
    const answered = await fake.graphRequestHandler?.(req, url, account)
    if (answered) return answered
    if (url.pathname === '/v1.0/me') return json(200, meBody(account))
    if (url.pathname === '/v1.0/me/mailFolders/inbox') {
      if (fake.mailbox === 'not_enabled')
        return json(
          404,
          graphError(
            'MailboxNotEnabledForRESTAPI',
            'The mailbox is either inactive, soft-deleted, or is hosted on-premise.',
          ),
        )
      if (fake.mailbox === 'not_found')
        return json(404, graphError('ErrorItemNotFound', 'The specified object was not found in the store.'))
      if (fake.mailbox === 'unavailable')
        return json(503, graphError('ServiceNotAvailable', 'The service is temporarily unavailable.'))
      return json(200, { id: 'AAMkInbox', displayName: 'Inbox', totalItemCount: 0 })
    }
    return json(404, graphError('ErrorItemNotFound', 'The specified object was not found in the store.'))
  }

  return fake
}
export type FakeMicrosoft = ReturnType<typeof createFakeMicrosoft>
