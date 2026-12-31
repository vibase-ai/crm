import type { CompleteAnswer, CompleteInput, ConnectorHost } from '@vibase/connector'
import { GRAPH_BASE, defaultFetch, graphErrorCode, tokenRequest, type Fetch } from './microsoft.js'
import { grantedCapabilities } from './scopes.js'
import { tenantOf } from './settings.js'

export interface CompleteDeps {
  fetch?: Fetch
  now?: () => number
}

const refuse = (code: string, message: string): CompleteAnswer => ({ refused: { code, message } })
const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

/** [[CHN1132]] planner decision 2: the notification URL, the redirect URI's own base: `<base>/connectors/microsoft/oauth/callback` becomes `<base>/connectors/microsoft/notifications`. The host has no base URL of its own. */
export function notificationUrlOf(redirectUri: string): string {
  const u = new URL(redirectUri)
  u.search = ''
  u.hash = ''
  u.pathname = /\/oauth\/callback$/.test(u.pathname)
    ? u.pathname.replace(/\/oauth\/callback$/, '/notifications')
    : '/connectors/microsoft/notifications'
  return u.toString()
}

/**
 * [[CHN211]] D13, planner decision 2: the code exchange (client secret and PKCE verifier), then `GET /me` for the account and `GET /me/mailFolders/inbox` as the mailbox check. The answer's capabilities are the asked ones whose scopes the token
 * holds; no ID token is read. The credential is the refresh token, a random `client_state` for notifications (D18), the `notification_url` Graph posts to (derived from `redirect_uri`) and when it was stored. Nothing here is logged and no refusal carries a token, the code or the secret.
 */
export async function complete(
  input: CompleteInput,
  host: ConnectorHost,
  deps: CompleteDeps = {},
): Promise<CompleteAnswer> {
  const doFetch = deps.fetch ?? defaultFetch
  const now = deps.now ?? Date.now
  const settings = await host.settings()
  if (!settings.client_id || !settings.client_secret)
    return refuse('exchange_failed', 'the Microsoft client_id and client_secret are not set')
  const token = await tokenRequest(doFetch, tenantOf(settings), {
    client_id: settings.client_id,
    client_secret: settings.client_secret,
    code: input.code,
    redirect_uri: input.redirect_uri,
    grant_type: 'authorization_code',
    code_verifier: input.code_verifier,
  })
  if (!token.ok || !token.access_token || !token.refresh_token)
    return refuse('exchange_failed', 'Microsoft did not accept the sign-in')
  const capabilities = grantedCapabilities(token.scope ?? '', input.capabilities)
  const [first, ...rest] = capabilities
  if (first === undefined) return refuse('scope_missing', 'no mail permission was granted at the consent screen')

  const graph = (path: string) =>
    doFetch(`${GRAPH_BASE}${path}`, { headers: { authorization: `Bearer ${token.access_token}` } }).catch(() => null)
  const me = await graph('/me?$select=id,displayName,mail,userPrincipalName,proxyAddresses')
  if (!me?.ok) return refuse('exchange_failed', 'Microsoft did not answer who signed in')
  let profile: {
    id?: unknown
    mail?: unknown
    userPrincipalName?: unknown
    proxyAddresses?: unknown
    displayName?: unknown
  }
  try {
    profile = (await me.json()) as typeof profile
  } catch {
    return refuse('exchange_failed', 'Microsoft did not answer who signed in')
  }
  const text = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
  const id = text(profile.id)
  // #1162, [[CHN211]] D26: the account's address is `mail`, else the primary (`SMTP:`) proxy address; `userPrincipalName` is the sign-in name, which for an account signed in by an alias is not the mailbox, so it is the last resort.
  const primaryProxy = Array.isArray(profile.proxyAddresses)
    ? text(profile.proxyAddresses.find((p) => typeof p === 'string' && p.startsWith('SMTP:'))?.slice(5))
    : undefined
  const address = text(profile.mail) ?? primaryProxy ?? text(profile.userPrincipalName)
  if (!id || !address) return refuse('exchange_failed', 'Microsoft did not answer who signed in')

  const inbox = await graph('/me/mailFolders/inbox')
  if (!inbox) return refuse('exchange_failed', 'Microsoft did not answer the mailbox check')
  if (!inbox.ok) {
    const code = await graphErrorCode(inbox)
    if (inbox.status === 404 || code === 'MailboxNotEnabledForRESTAPI')
      return refuse('mailbox_unsupported', 'this account has no Outlook mailbox Microsoft Graph can read')
    return refuse('exchange_failed', 'Microsoft did not answer the mailbox check')
  }

  const displayName = text(profile.displayName)
  return {
    account_id: id,
    address,
    ...(displayName ? { display_name: displayName } : {}),
    capabilities: [first, ...rest],
    credential: {
      refresh_token: token.refresh_token,
      client_state: b64url(crypto.getRandomValues(new Uint8Array(32))),
      notification_url: notificationUrlOf(input.redirect_uri),
      refreshed_at: new Date(now()).toISOString(),
    },
  }
}
