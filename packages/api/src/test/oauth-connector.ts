import { defineConnector, defineProvider, type ConnectorHost } from '@vibase/connector'

// [[CHN211]] D3-D8: the test-only fixture of an OAuth connector and its fake provider, which prove the kit's `authorize`/`complete`, core's `connections.authorize`, the connector callback and the connect unit's reconnect path before the
// real Outlook connector exists (#1131). One `email` channel, `capture` and `send`. Not shipped: nothing outside tests imports it.
export const OAUTH_ID = 'oauth-fixture'
export const OAUTH_PROVIDER = 'oauthfix'
export const oauthProvider = defineProvider({ id: OAUTH_PROVIDER })

export interface FakeAccount {
  account_id: string
  address: string
  display_name?: string
}
interface IssuedCode {
  challenge: string
  redirect_uri: string
  account: FakeAccount
  capabilities: readonly string[]
}

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
const s256 = async (verifier: string): Promise<string> =>
  b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))

/** What the fixture's handlers saw, in order, and the fake provider's knobs; `resetOAuth` clears both. */
export const oauthCalls = {
  authorize: [] as Array<Record<string, unknown>>,
  complete: [] as Array<Record<string, unknown>>,
  connected: [] as Array<Record<string, unknown>>,
  /** `authorize` and `complete`: answer normally, refuse with a code, throw, or answer a shape nobody defined. */
  authorizeMode: 'ok' as 'ok' | 'refuse' | 'throw' | 'invalid',
  completeMode: 'ok' as 'ok' | 'refuse' | 'throw' | 'no_credential',
  /** The capabilities `complete` answers; default: those it was asked for. */
  grant: undefined as readonly string[] | undefined,
  /** Order of events across the host: `connected` records the number of connection rows its host lists, so a test sees whether the commit had happened. */
  connectedSaw: [] as Array<readonly { id: string; account_id: string }[]>,
}
const codes = new Map<string, IssuedCode>()
let counter = 0
export const resetOAuth = (): void => {
  oauthCalls.authorize.length = 0
  oauthCalls.complete.length = 0
  oauthCalls.connected.length = 0
  oauthCalls.connectedSaw.length = 0
  oauthCalls.authorizeMode = 'ok'
  oauthCalls.completeMode = 'ok'
  oauthCalls.grant = undefined
  codes.clear()
  counter = 0
}

/** The fake provider's consent: the person approves at `authorizeUrl` as `account`; answers the callback URL the provider redirects the browser to, with a code. `error` answers the provider's own error instead. */
export function consent(authorizeUrl: string, account: FakeAccount, options: { error?: string } = {}): string {
  const u = new URL(authorizeUrl)
  const redirect = new URL(u.searchParams.get('redirect_uri')!)
  redirect.searchParams.set('state', u.searchParams.get('state')!)
  if (options.error) {
    redirect.searchParams.set('error', options.error)
    return redirect.toString()
  }
  const code = `code-${++counter}`
  codes.set(code, {
    challenge: u.searchParams.get('code_challenge')!,
    redirect_uri: u.searchParams.get('redirect_uri')!,
    account,
    capabilities: (u.searchParams.get('capabilities') ?? '').split(' ').filter(Boolean),
  })
  redirect.searchParams.set('code', code)
  return redirect.toString()
}

/** `over` replaces any declared field (a test builds a connector without `capture`, or with another address kind). */
export const oauthConnector = (over: Record<string, unknown> = {}) =>
  defineConnector({
    id: OAUTH_ID,
    provider: oauthProvider,
    channels: ['email'],
    capabilities: ['capture', 'send'],
    authorize: (async (
      input: { redirect_uri: string; state: string; code_challenge: string; capabilities: string[] },
      host?: ConnectorHost,
    ) => {
      oauthCalls.authorize.push({ ...input, settings: host ? await host.settings() : {} })
      if (oauthCalls.authorizeMode === 'throw') throw new Error('provider secret leaked in a throw')
      if (oauthCalls.authorizeMode === 'refuse')
        return { refused: { code: 'settings_missing', message: 'set the client id first' } }
      if (oauthCalls.authorizeMode === 'invalid') return { url: 42 }
      const url = new URL('https://login.fakeprovider.test/authorize')
      url.searchParams.set('redirect_uri', input.redirect_uri)
      url.searchParams.set('state', input.state)
      url.searchParams.set('code_challenge', input.code_challenge)
      url.searchParams.set('code_challenge_method', 'S256')
      url.searchParams.set('capabilities', input.capabilities.join(' '))
      return { url: url.toString() }
    }) as never,
    complete: (async (
      input: { code: string; redirect_uri: string; code_verifier: string; capabilities: string[] },
      host?: ConnectorHost,
    ) => {
      oauthCalls.complete.push({ ...input, settings: host ? await host.settings() : {} })
      if (oauthCalls.completeMode === 'throw') throw new Error('provider body: {"access_token":"secret"}')
      if (oauthCalls.completeMode === 'refuse')
        return { refused: { code: 'scope_missing', message: 'no mail scope was granted' } }
      const issued = codes.get(input.code)
      if (
        !issued ||
        issued.redirect_uri !== input.redirect_uri ||
        issued.challenge !== (await s256(input.code_verifier))
      )
        return { refused: { code: 'exchange_failed', message: 'the provider refused the code' } }
      const base = {
        account_id: issued.account.account_id,
        address: issued.account.address,
        ...(issued.account.display_name ? { display_name: issued.account.display_name } : {}),
        capabilities: oauthCalls.grant ?? input.capabilities,
      }
      return oauthCalls.completeMode === 'no_credential'
        ? base
        : { ...base, credential: { refresh_token: `rt-${issued.account.account_id}-${input.code}` } }
    }) as never,
    send: (async () => ({ kind: 'sent', result: {} })) as never,
    connected: (async (connection: Record<string, unknown>, host?: ConnectorHost) => {
      oauthCalls.connected.push(connection)
      oauthCalls.connectedSaw.push(host ? await host.connections() : [])
    }) as never,
    ...over,
  } as never)
