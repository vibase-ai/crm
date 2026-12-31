// OAuth connect for a connector ([[CHN211]] D3-D6): `connections.authorize { connector }` builds the consent URL through the connector's `authorize`, and `GET /connectors/<provider>/oauth/callback` (core's, answered before the provider's
// ingress) checks the state and the person, calls the connector's `complete`, runs the connect unit and tells the connector with `connected`. The connector owns its provider's endpoints, scopes and exchange; core owns the state, the person
// and the records. Every refusal answers a short code (a redirect parameter or the built-in page), writes nothing and emits nothing: nothing from the provider, the query string or a secret reaches the page, and a connector's own code or the class
// of what it threw is logged, never shown.
import type { Context } from 'hono'
import { execute, uuidv7, type StorageBinding } from '@vibase/storage'
import type { Role, ScopePolicy } from '../auth/roles.js'
import type { ConnectorHostApi } from '../connectors/host.js'
import { ApiError } from '../errors.js'
import { normalizeIdentityValue } from '../identity/normalize.js'
import { ScopeSet } from '../scopes.js'
import type { PreparedEnv } from '../storage/definition.js'
import { CaptureOwned, connectorCaptureOwnerOperation } from './capture-owner.js'
import {
  CONNECTOR_CONNECT_ERROR_TEXT,
  connectRedirect,
  connectedPage,
  noCallbackRoute,
  notConnectedPage,
  sessionBinding,
  stillAdmitted,
  userSubjectOperation,
  type CallbackSession,
  type ConnectError,
} from './callback.js'
import { PurgeInProgress, purgeUnfinishedOperation } from './connect.js'
import { AccountConnected, connectConnector, liveConnectionOperation } from './connector-connect.js'
import { credentialsKeyOf } from './config.js'
import type { CredentialStore } from './credential-store.js'
import { sealToken } from './credentials.js'
import { addressKindOf, type InstalledConnector } from './installed.js'
import { pkceChallenge, pkceVerifier, signState, verifyState } from './state.js'

/** The path of a provider's connector callback ([[CHN1066]] D18's prefix): what the redirect URI names and the composition routes to core. */
export const connectorCallbackPath = (provider: string): string =>
  `/connectors/${encodeURIComponent(provider)}/oauth/callback`
/** The redirect URI of a provider's connector callback under `base`: what `authorize` and `complete` are given and what the owner registers at the provider ([[CHN211]] D6, D12). One derivation for all three. */
export const connectorRedirectUri = (base: string, provider: string): string =>
  `${base}${connectorCallbackPath(provider)}`
export const CONNECTOR_CALLBACK_ROUTE = '/connectors/:provider/oauth/callback'
const CALLBACK_PATH_PATTERN = /^\/connectors\/[^/]+\/oauth\/callback$/
/** Whether a request path is exactly a connector's OAuth callback: the one path of `/connectors/<provider>/*` that is core's. */
export const isConnectorOAuthCallback = (pathname: string): boolean => CALLBACK_PATH_PATTERN.test(pathname)

/** [[CHN5]] D9: the state outlives the person's visit to the provider's consent screen by ten minutes. */
const STATE_TTL_MS = 10 * 60_000
const MAX_ACCOUNT_ID = 200
/** The code a connector may refuse with (1069.4): lower snake case, 1 to 64 characters. */
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/

/** The instance values a connector's OAuth connect needs, whether or not Google is configured: the state secret, the sealing key and where the person comes back to. */
export interface ConnectorOAuthConfig {
  stateSecret: string
  /** The AES-256 key, decoded. */
  credentialsKey: Uint8Array
  keyVersion: number
  /** `PUBLIC_BASE_URL` without a trailing slash; null when unset (the redirect URI then uses the request's origin). */
  publicBaseUrl: string | null
  /** `CONNECT_RETURN_URL`: where the callback redirects; null: the instance's own page, else the built-in page. */
  returnUrl: string | null
}

const present = (v: string | undefined): v is string => typeof v === 'string' && v.trim() !== ''

/** `PUBLIC_BASE_URL` without a trailing slash; null when unset. */
export const publicBaseUrlOf = (env: Record<string, string | undefined>): string | null =>
  present(env.PUBLIC_BASE_URL) ? env.PUBLIC_BASE_URL.trim().replace(/\/+$/, '') : null

/** Reads the connector OAuth configuration from the Worker's variables: null unless `OAUTH_STATE_SECRET` is set and `CREDENTIALS_KEY` is a usable key. */
export function parseConnectorOAuthConfig(env: Record<string, string | undefined>): ConnectorOAuthConfig | null {
  const { key, keyVersion } = credentialsKeyOf(env)
  if (!present(env.OAUTH_STATE_SECRET) || key === null || keyVersion === null) return null
  return {
    stateSecret: env.OAUTH_STATE_SECRET,
    credentialsKey: key,
    keyVersion,
    publicBaseUrl: publicBaseUrlOf(env),
    returnUrl: present(env.CONNECT_RETURN_URL) ? env.CONNECT_RETURN_URL.trim() : null,
  }
}

/** What `connections.authorize` needs for a connector: the configuration, asked on each use. */
export interface ConnectorOAuthRuntime {
  config: () => ConnectorOAuthConfig | null
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const failed = (what: string): ApiError =>
  new ApiError(502, 'connector_failed', `the connector did not answer the ${what} with a valid answer`)
const nameOf = (err: unknown): string => (err instanceof Error ? err.name : 'error')

/** A refusal `{ refused: { code, message } }` of a connector: 422 with its code on `connections.authorize`; returns null for any other answer. */
function refusalOf(raw: Record<string, unknown>): { code: string; message: string } | null | 'malformed' {
  if (!Object.hasOwn(raw, 'refused')) return null
  const refused = raw.refused
  if (
    Object.keys(raw).length !== 1 ||
    !isObject(refused) ||
    typeof refused.code !== 'string' ||
    !REFUSAL_CODE.test(refused.code) ||
    typeof refused.message !== 'string' ||
    refused.message.length === 0
  )
    return 'malformed'
  return { code: refused.code, message: refused.message }
}

/**
 * `connections.authorize { connector, capabilities? }` ([[CHN211]] D4, D5): the connector's consent URL. Refusal order: the connector (`404`), whether it connects through the browser (`422 authorize_unsupported`), the capabilities
 * (`422 capability_not_offered`), the instance's configuration (`501 provider_not_configured`), then the connector's own answer (a refusal is `422` with its code; a throw or a shape nobody defined is `502 connector_failed`).
 */
export async function authorizeConnector(
  env: PreparedEnv,
  input: { connector: string; capabilities?: readonly string[] | undefined; origin: string | undefined },
  deps: {
    connectors: readonly InstalledConnector[]
    hostFor?: ((c: InstalledConnector) => ConnectorHostApi) | undefined
    oauth: ConnectorOAuthRuntime | undefined
  },
): Promise<{ authorize_url: string; expires_at: string }> {
  const installed = deps.connectors.find((c) => c.id === input.connector)
  if (!installed) throw new ApiError(404, 'connector_not_installed', `no connector "${input.connector}" is installed`)
  if (typeof installed.authorize !== 'function' || typeof installed.complete !== 'function')
    throw new ApiError(
      422,
      'authorize_unsupported',
      `connector "${installed.id}" does not connect through the browser: connect it with connections.create`,
    )
  const offered = installed.capabilities ?? []
  const requested = [...new Set(input.capabilities ?? offered)]
  const missing = requested.filter((c) => !offered.includes(c))
  if (missing.length > 0)
    throw new ApiError(
      422,
      'capability_not_offered',
      `connector "${installed.id}" does not offer ${missing.join(', ')} (it offers ${offered.join(', ')})`,
    )
  const config = deps.oauth?.config()
  if (!config)
    throw new ApiError(
      501,
      'provider_not_configured',
      'connecting through a provider needs OAUTH_STATE_SECRET and CREDENTIALS_KEY on this deployment',
    )
  const base = config.publicBaseUrl ?? input.origin
  if (!base)
    throw new ApiError(501, 'provider_not_configured', 'PUBLIC_BASE_URL is not set and the request has no origin')
  const nonce = btoa(String.fromCharCode(...env.randomBytes(16)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  const expiresAt = env.now.getTime() + STATE_TTL_MS
  const state = await signState(config.stateSecret, {
    user_id: env.actor.id,
    nonce,
    expires_at: expiresAt,
    connector: installed.id,
    capabilities: requested,
  })
  const challenge = await pkceChallenge(await pkceVerifier(config.stateSecret, nonce))
  let raw: unknown
  try {
    raw = await (installed.authorize as (input: unknown, host?: unknown) => unknown)(
      {
        redirect_uri: connectorRedirectUri(base, installed.provider.id),
        state,
        code_challenge: challenge,
        capabilities: requested,
      },
      deps.hostFor?.(installed),
    )
  } catch (err) {
    // The class only: a connector's message may carry a provider's text or a secret.
    console.error(`[connector] ${installed.id}: authorize failed (${nameOf(err)})`)
    throw failed('authorize')
  }
  if (!isObject(raw)) throw failed('authorize')
  const refused = refusalOf(raw)
  if (refused === 'malformed') throw failed('authorize')
  if (refused) throw new ApiError(422, refused.code, refused.message)
  let url: URL | null = null
  try {
    url = typeof raw.url === 'string' ? new URL(raw.url) : null
  } catch {
    url = null
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw failed('authorize')
  return { authorize_url: url.toString(), expires_at: new Date(expiresAt).toISOString() }
}

export interface ConnectorCallbackDeps {
  /** The instance's values; null: the connect is unavailable and the route answers 404. */
  config: () => ConnectorOAuthConfig | null
  /** [[CORE572]]: how the callback binds the browser to the person who started the connect, named by the composition from the auth provider. */
  session: CallbackSession
  /** [[CORE758]] D8: where a connection's sealed credential goes, in the control database. Null: no control store, and the route answers 404. */
  credentials: CredentialStore | null
  connectors: readonly InstalledConnector[]
  hostFor?: ((c: InstalledConnector) => ConnectorHostApi) | undefined
  roleOf: ((authSubject: string) => Promise<Role | null>) | null
  policy: ScopePolicy
  declaredScopes: readonly string[]
  /** [[UI469]] D5: the page of this instance the callback returns to when `CONNECT_RETURN_URL` is unset. Absent: the built-in result page. */
  defaultReturnPath?: string | undefined
  storage: (c: Context) => StorageBinding
  clock?: (() => Date) | undefined
  newId?: (() => string) | undefined
  randomBytes?: ((n: number) => Uint8Array) | undefined
}

/** `GET /connectors/<provider>/oauth/callback`: the connect of a connector that connects through the browser. */
export function connectorCallbackHandler(deps: ConnectorCallbackDeps): (c: Context) => Promise<Response> {
  return async (c) => {
    const config = deps.config()
    if (!config || !deps.credentials) return noCallbackRoute(c)
    const credentials = deps.credentials
    const providerId = c.req.param('provider') ?? ''
    const storage = deps.storage(c)
    if (storage.kind !== 'd1')
      return c.json(
        { error: { code: 'not_implemented', message: 'connector connections are implemented for D1 only' } },
        501,
      )
    const url = new URL(c.req.url)
    const now = (deps.clock ?? (() => new Date()))()

    // [[UI469]] D5: a set CONNECT_RETURN_URL always wins; else the instance's own page when the composition names one; else null (the built-in page).
    const returnTarget = (): string | null => {
      if (config.returnUrl) return config.returnUrl
      if (!deps.defaultReturnPath) return null
      return `${config.publicBaseUrl ?? url.origin}${deps.defaultReturnPath}`
    }
    const refuse = (code: ConnectError): Response => {
      console.warn(`[connector] ${providerId}: connect refused: ${code}`)
      const target = returnTarget()
      if (target) return connectRedirect(target, { status: 'error', code })
      return notConnectedPage(code, CONNECTOR_CONNECT_ERROR_TEXT)
    }

    const q = url.searchParams
    const state = q.get('state')
    const claims = state ? await verifyState(config.stateSecret, state, now.getTime()) : null
    // [[CHN211]] D5: a state of Google's has no connector, one of another provider's connector names another provider; a state of this provider asks for what its connector offers.
    const installed = claims?.connector ? deps.connectors.find((x) => x.id === claims.connector) : undefined
    if (
      !claims ||
      !installed ||
      installed.provider.id !== providerId ||
      typeof installed.authorize !== 'function' ||
      typeof installed.complete !== 'function' ||
      !(claims.capabilities ?? []).every((cap) => (installed.capabilities ?? []).includes(cap))
    )
      return refuse('state_invalid')
    const requested = claims.capabilities as string[]

    const binding = storage
    const organizationId = binding.organizationId
    const identity = { kind: 'tenant' as const, actorId: claims.user_id, organizationId }
    let subject: string | null | undefined
    const stateSubject = async (): Promise<string | null> =>
      (subject ??= (await execute(binding, identity, userSubjectOperation(claims.user_id))).value)
    // [[CORE572]] D8: the state only proves who started the connect, not who is in this browser. Refused before `consent_denied` and before any call to the connector.
    const bound = await sessionBinding(deps.session, c.req.raw.headers, stateSubject)
    if (bound !== 'ok') return refuse(bound)
    if (q.get('error')) return refuse('consent_denied')
    const code = q.get('code')
    const base = config.publicBaseUrl ?? url.origin
    if (!code) return refuse('exchange_failed')
    // D33: the person must still be admitted, asked before the connector spends the code.
    const admitted = await stillAdmitted(deps, stateSubject)
    if (admitted !== 'ok') return refuse(admitted)

    const host = deps.hostFor?.(installed)
    // The connector: its exchange and its account. A throw, a refusal and an answer nobody defined are all `connector_failed`; the log names the connector's code or the error's class, never the body.
    let raw: unknown
    try {
      raw = await (installed.complete as (input: unknown, host?: unknown) => unknown)(
        {
          code,
          redirect_uri: connectorRedirectUri(base, providerId),
          code_verifier: await pkceVerifier(config.stateSecret, claims.nonce),
          capabilities: requested,
        },
        host,
      )
    } catch (err) {
      console.error(`[connector] ${installed.id}: complete failed (${nameOf(err)})`)
      return refuse('connector_failed')
    }
    const kind = addressKindOf(installed)
    let account: { account_id: string; address: string; capabilities: string[]; credential: unknown }
    {
      const refused = isObject(raw) ? refusalOf(raw) : 'malformed'
      if (refused && refused !== 'malformed') {
        console.warn(`[connector] ${installed.id}: complete refused (${refused.code})`)
        return refuse('connector_failed')
      }
      const a = raw as Record<string, unknown>
      let address: string | null = null
      if (!refused && typeof a.address === 'string') {
        try {
          address = normalizeIdentityValue(kind, a.address)
        } catch {
          address = null
        }
      }
      if (
        refused ||
        typeof a.account_id !== 'string' ||
        a.account_id.length === 0 ||
        a.account_id.length > MAX_ACCOUNT_ID ||
        address === null ||
        (a.display_name !== undefined && typeof a.display_name !== 'string') ||
        !Array.isArray(a.capabilities) ||
        a.capabilities.length === 0 ||
        !a.capabilities.every((x) => typeof x === 'string' && requested.includes(x)) ||
        a.credential === undefined ||
        a.credential === null
      ) {
        console.warn(`[connector] ${installed.id}: complete answered a shape nobody defined`)
        return refuse('connector_failed')
      }
      account = {
        account_id: a.account_id,
        address,
        capabilities: [...new Set(a.capabilities as string[])],
        credential: a.credential,
      }
    }

    // What would refuse the connect, asked before any credential is sealed: a purge of the account, the account connected another way, another connection capturing the address.
    const provider = installed.provider.id
    try {
      const live = (await execute(binding, identity, liveConnectionOperation(provider, account.account_id))).value
      if (live && live.connector !== installed.id) {
        console.warn(`[connector] ${installed.id}: the account is connected through another connector`)
        return refuse('connector_failed')
      }
      // [[CHN211]] D32: a reconnect keeps the connection's own address (the owner may have corrected it); `complete`'s address is for the first connect only. Everything below (the guard, the unit, the hook, the page) takes the kept one.
      if (live?.address) account = { ...account, address: live.address }
      // #1176: what a connect that made a second connection of one person's account can be told apart by: whether the account's id matched a live row.
      console.info(
        `[connector] ${installed.id}: connect ${live ? `reconnects ${live.id}` : 'finds no live connection of this account'}`,
      )
      if ((await execute(binding, identity, purgeUnfinishedOperation(account.account_id, provider))).value)
        return refuse('purge_in_progress')
      if (
        account.capabilities.includes('capture') &&
        (
          await execute(
            binding,
            identity,
            connectorCaptureOwnerOperation(account.address, provider, {
              only: 'any',
              kind,
              ...(live ? { exceptId: live.id } : {}),
            }),
          )
        ).value
      )
        return refuse('capture_owned')
    } catch {
      return refuse('temporarily_unavailable')
    }

    // Acting as the user ([[CHN5]] D9, D21): the credential in the control database first, then one CRM unit ([[CORE758]] D9).
    const env: PreparedEnv = {
      actor: { id: claims.user_id, kind: 'user' },
      organizationId,
      scopes: ScopeSet.parse([]),
      now,
      newId: deps.newId ?? (() => uuidv7(now)),
      randomBytes: deps.randomBytes ?? ((n) => crypto.getRandomValues(new Uint8Array(n))),
    }
    let done: Awaited<ReturnType<typeof connectConnector>>
    try {
      // The same sealed form the host's `storeCredential` writes (JSON, `sealToken`), so the connector reads it back with `host.credentials`.
      const sealed = await sealToken(config.credentialsKey, JSON.stringify(account.credential), env.randomBytes(12))
      done = await connectConnector({ binding, credentials }, env, {
        installed,
        kind,
        address: account.address,
        account_id: account.account_id,
        capabilities: account.capabilities,
        sealed,
        key_version: config.keyVersion,
      })
    } catch (err) {
      if (err instanceof PurgeInProgress) return refuse('purge_in_progress')
      if (err instanceof CaptureOwned) return refuse('capture_owned')
      if (err instanceof AccountConnected) return refuse('connector_failed')
      if (err instanceof ApiError && err.code === 'capture_owned') return refuse('capture_owned')
      if (err instanceof ApiError && err.code === 'purge_in_progress') return refuse('purge_in_progress')
      if (err instanceof ApiError && err.code === 'already_connected') return refuse('connector_failed')
      console.error(`[connector] ${installed.id}: connect unit failed (${nameOf(err)})`)
      return refuse('temporarily_unavailable')
    }
    // After the unit has committed ([[CHN1124]] D8): a call before it could name a connection that never existed. A reconnect runs it too (planner decision 2). A throw is logged by its class and never undoes the connect.
    if (typeof installed.connected === 'function') {
      try {
        await (installed.connected as (connection: unknown, host?: unknown) => unknown)(
          {
            id: done.record.id,
            account_id: account.account_id,
            address: account.address,
            capabilities: account.capabilities,
          },
          host,
        )
      } catch (err) {
        console.error(`[connector] ${installed.id}: connected failed (${nameOf(err)})`)
      }
    }
    const target = returnTarget()
    if (target) return connectRedirect(target, { status: 'connected', connection_id: done.record.id })
    return connectedPage(account.address)
  }
}
