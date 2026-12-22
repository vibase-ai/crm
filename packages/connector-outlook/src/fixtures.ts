// Microsoft's documented shapes, as the fake Microsoft (`fake-microsoft.ts`) answers them. Written from the published references (fetched 2026-12-22), never from memory:
//   the v2.0 authorization-code and refresh-token flows, the token response and the token error body (`error`, `error_description`, `error_codes`, `timestamp`, `trace_id`, `correlation_id`):
//     https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow
//   GET /me (a user's default properties: `id`, `displayName`, `mail`, `userPrincipalName`; `mail` may be null for an account with no mailbox address):
//     https://learn.microsoft.com/en-us/graph/api/user-get
//   Graph's error body, a single `error` object with `code`, `message` and an optional `innerError`:
//     https://learn.microsoft.com/en-us/graph/errors
// The token endpoint's documented error codes used here: `invalid_grant` (code or refresh token invalid or expired), `invalid_client`, `interaction_required` (non-standard on /token: another step or consent is needed).
// The documentation's sample shows `scope` percent-encoded and space-separated scopes are the OAuth standard: the connector reads either (planner decision 2).

export interface TokenSuccess {
  token_type: 'Bearer'
  scope: string
  expires_in: number
  ext_expires_in: number
  access_token: string
  refresh_token: string
}

export const tokenSuccess = (p: {
  access: string
  refresh: string
  scope: string
  expiresIn?: number
}): TokenSuccess => ({
  token_type: 'Bearer',
  scope: p.scope,
  expires_in: p.expiresIn ?? 3599,
  ext_expires_in: p.expiresIn ?? 3599,
  access_token: p.access,
  refresh_token: p.refresh,
})

export interface TokenError {
  error: string
  error_description: string
  error_codes: number[]
  timestamp: string
  trace_id: string
  correlation_id: string
  suberror?: string
}

const AADSTS: Record<string, number> = {
  invalid_grant: 70000,
  invalid_client: 7000215,
  interaction_required: 50076,
  invalid_request: 900144,
}
export const tokenError = (error: string, suberror?: string): TokenError => ({
  error,
  error_description: `AADSTS${AADSTS[error] ?? 70000}: the request failed.\r\nTrace ID: 0000aaaa-11bb-cccc-dd22-eeeeee333333\r\nCorrelation ID: aaaa0000-bb11-2222-33cc-444444dddddd\r\nTimestamp: 2026-12-22 02:02:12Z`,
  error_codes: [AADSTS[error] ?? 70000],
  timestamp: '2026-12-22 02:02:12Z',
  trace_id: '0000aaaa-11bb-cccc-dd22-eeeeee333333',
  correlation_id: 'aaaa0000-bb11-2222-33cc-444444dddddd',
  ...(suberror ? { suberror } : {}),
})

export interface MeBody {
  '@odata.context'?: string
  id: string
  displayName: string | null
  mail: string | null
  userPrincipalName: string
}
export const meBody = (a: {
  id: string
  mail: string | null
  userPrincipalName: string
  displayName?: string
}): MeBody => ({
  '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#users/$entity',
  id: a.id,
  displayName: a.displayName ?? null,
  mail: a.mail,
  userPrincipalName: a.userPrincipalName,
})

export const graphError = (code: string, message = 'The request failed.') => ({
  error: {
    code,
    message,
    innerError: { 'request-id': 'aaaa0000-bb11-2222-33cc-444444dddddd', date: '2026-12-22T02:02:12' },
  },
})
