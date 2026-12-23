import type { AuthorizeAnswer, AuthorizeInput, ConnectorHost } from '@vibase/connector'
import { scopesFor } from './scopes.js'
import { tenantOf } from './settings.js'

/** `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/<endpoint>`: the identity platform's v2.0 endpoints (CHN211 D12). */
export const loginUrl = (tenant: string, endpoint: 'authorize' | 'token'): string =>
  `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/${endpoint}`

/** [[CHN211]] D13: Microsoft's consent URL for the asked capabilities: the code flow with PKCE (S256), `response_mode=query` and the account picker; `settings_missing` until the owner has set the app registration's client id and secret. */
export async function authorize(input: AuthorizeInput, host: ConnectorHost): Promise<AuthorizeAnswer> {
  const settings = await host.settings()
  if (!settings.client_id || !settings.client_secret)
    return {
      refused: {
        code: 'settings_missing',
        message: 'set the Microsoft client_id and client_secret (the app registration) before connecting Outlook',
      },
    }
  const url = new URL(loginUrl(tenantOf(settings), 'authorize'))
  url.searchParams.set('client_id', settings.client_id)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', input.redirect_uri)
  url.searchParams.set('response_mode', 'query')
  url.searchParams.set('scope', scopesFor(input.capabilities))
  url.searchParams.set('state', input.state)
  url.searchParams.set('code_challenge', input.code_challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('prompt', 'select_account')
  return { url: url.toString() }
}
