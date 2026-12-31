import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { uuidv7 } from '@vibase/storage'
import { SCOPE_POLICY, type Role } from '../auth/roles.js'
import { createConnectorHost, type ConnectorHostPorts } from '../connectors/host.js'
import { memoryObjectStore } from '../objects/store.js'
import { createVibaseRegistry } from '../operations.js'
import { proposalMeta } from '../proposal.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, controlCredentials, type Engine } from '../test/engines.js'
import { deploymentGmailLoader } from './gmail-loader.js'
import {
  OAUTH_ID,
  OAUTH_PROVIDER,
  consent,
  oauthCalls,
  oauthConnector,
  resetOAuth,
  type FakeAccount,
} from '../test/oauth-connector.js'
import { nodeStreams } from '../test/streams.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { CONNECT_ERROR_TEXT, type CallbackSession } from './callback.js'
import { openToken } from './credentials.js'
import { pkceChallenge, pkceVerifier, signState, verifyState } from './state.js'

// [[CHN211]] groups 3, 4 and 6 (D4-D7): `connections.authorize` for a connector, the connector callback's order and every refusal, and the connect unit's reconnect path. On a local D1 binding with the test-only fixture connector
// and its fake provider (`test/oauth-connector.ts`); nothing reaches the network.
const KEY_BYTES = new Uint8Array(32).fill(5)
const SECRET = 'state-secret-for-connectors'
const BASE = 'https://vibase.test'
const CALLBACK = `/connectors/${OAUTH_PROVIDER}/oauth/callback`
const CONFIG = {
  stateSecret: SECRET,
  credentialsKey: KEY_BYTES,
  keyVersion: 1,
  publicBaseUrl: BASE as string | null,
  returnUrl: null as string | null,
}
const ANN: FakeAccount = { account_id: 'acct-ann', address: 'Ann@Example.test', display_name: 'Ann' }

let e: Engine
let now: Date
let config: typeof CONFIG | null
let roles: Map<string, Role | null>
let sessions: Map<string, string>
const ports: ConnectorHostPorts = {
  settings: async () => ({ client_id: 'c1' }),
  credential: async () => null,
  storeCredential: async () => {},
}
const direct = defineConnector({
  id: 'direct-fixture',
  provider: defineProvider({ id: 'directp' }),
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect: (async (input: { address: string; capabilities: string[] }) => ({
    account_id: `d-${input.address}`,
    capabilities: input.capabilities,
  })) as never,
} as never)

/** A second connector that connects through the browser, of another provider: a state naming it must not be accepted at this provider's callback. */
const otherOAuth = () => oauthConnector({ id: 'other-oauth', provider: defineProvider({ id: 'otherfix' }) })

const hostFor = (c: { id: string; provider: { id: string }; channels?: readonly string[] }) =>
  createConnectorHost(
    {
      binding: e.binding,
      organizationId: e.organizationId,
      objects: memoryObjectStore(),
      streams: nodeStreams(),
      clock: () => now,
      newId: () => uuidv7(now),
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      ports,
    },
    c,
  )
const readSession = async (headers: Headers): Promise<string | null> => {
  const token = /(?:^|;\s*)sid=([^;]+)/.exec(headers.get('cookie') ?? '')?.[1]
  return token ? (sessions.get(token) ?? null) : null
}
const BETTER_AUTH: CallbackSession = { mode: 'better-auth', read: readSession }
const cookieOf = (userId: string) => `sid=s-${userId === e.user2Id ? e.user2Subject : e.userSubject}`

const buildApp = (
  over: {
    connectors?: unknown[]
    credentials?: typeof e.credentials
    defaultReturnPath?: string | null
    config?: typeof CONFIG | null
    roleOf?: (s: string) => Promise<Role | null>
    gmail?: boolean
  } = {},
) =>
  createApp({
    storage: () => e.binding,
    credentials: over.credentials ?? e.credentials,
    userAuthenticator: fakeUserAuthenticator(),
    clock: () => now,
    newId: () => uuidv7(now),
    connectors: (over.connectors ?? [oauthConnector(), otherOAuth(), direct]) as never,
    connectorHost: hostFor as never,
    connectorOAuth: {
      config: () => (over.config === undefined ? config : over.config),
      session: BETTER_AUTH,
      policy: SCOPE_POLICY,
      roleOf: over.roleOf ?? (async (subject: string) => roles.get(subject) ?? null),
      ...(over.defaultReturnPath === null ? {} : { defaultReturnPath: over.defaultReturnPath ?? '/app/accounts' }),
    },
    ...(over.gmail
      ? {
          gmail: {
            ...deploymentGmailLoader(
              {
                GOOGLE_CLIENT_ID: 'g-client',
                GOOGLE_CLIENT_SECRET: 'g-secret',
                OAUTH_STATE_SECRET: SECRET,
                CREDENTIALS_KEY: Buffer.from(KEY_BYTES).toString('base64'),
                PUBLIC_BASE_URL: BASE,
              },
              { syncBound: false },
            ),
            credentials: e.credentials!,
            session: BETTER_AUTH,
            policy: SCOPE_POLICY,
            roleOf: async () => 'owner' as Role,
          },
        }
      : {}),
  } as never)
let app: ReturnType<typeof buildApp>

beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  now = new Date('2026-12-01T10:00:00.000Z')
  config = { ...CONFIG }
  roles = new Map([
    [e.userSubject, 'owner'],
    [e.user2Subject, 'member'],
  ])
  sessions = new Map([
    [`s-${e.userSubject}`, e.userSubject],
    [`s-${e.user2Subject}`, e.user2Subject],
  ])
  resetOAuth()
  app = buildApp()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

const token = (userId: string, scopes: string[], kind: 'user' | 'agent' = 'user') =>
  mintTestUserToken({ userId, organizationId: e.organizationId, scopes, kind })
const post = (
  path: string,
  body: unknown,
  o: { as?: string; kind?: 'user' | 'agent'; via?: ReturnType<typeof buildApp>; origin?: string } = {},
) =>
  (o.via ?? app).request(`${o.origin ?? BASE}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token(o.as ?? e.userId, ['connections:read', 'connections:write'], o.kind)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
const authorize = async (body: Record<string, unknown> = { connector: OAUTH_ID }, as = e.userId) => {
  const res = await post('/meta/v1/connections/authorize', body, { as })
  return { status: res.status, body: (await res.json()) as any }
}
/** The whole trip up to the callback: authorize, the person consents as `account`, the URL the browser comes back to. */
async function trip(
  account: FakeAccount = ANN,
  as = e.userId,
  body: Record<string, unknown> = { connector: OAUTH_ID },
) {
  const a = await authorize(body, as)
  expect(a.status, JSON.stringify(a.body)).toBe(200)
  return consent(a.body.authorize_url, account)
}
const callback = (url: string, o: { as?: string; cookie?: string | null; via?: ReturnType<typeof buildApp> } = {}) => {
  const cookie = o.cookie === undefined ? cookieOf(o.as ?? e.userId) : o.cookie
  return (o.via ?? app).request(url, cookie ? { headers: { cookie } } : {})
}
const rows = (t: string) => e.rows(t)
/** A live own identity no test connection captures through: what a seeded connection of another account stands on. */
const seedIdentity = (value = 'seed@example.test') =>
  e.insert('identities', { kind: 'email', value, contact_id: null, own: true })
const live = async () => (await rows('connections')).filter((c) => c.deleted_at === null)
const creds = () => controlCredentials(e)
const resourceEvents = async () => (await rows('events')).filter((r) => /^connection\./.test(r.type as string))
const snapshot = async () => ({
  connections: (await rows('connections')).length,
  identities: (await rows('identities')).length,
  events: (await rows('events')).length,
  credentials: (await creds()).map((r) => r.id),
})
const redirectOf = (res: Response) => {
  expect(res.status).toBe(302)
  const u = new URL(res.headers.get('location')!)
  return { path: u.pathname, params: Object.fromEntries(u.searchParams) }
}

describe('group 3: connections.authorize for a connector (D4, D5)', () => {
  it('answers the connector’s URL; the connector got the core redirect URI, the signed state and the S256 challenge of the state’s nonce; capabilities default to all it offers', async () => {
    const r = await authorize()
    expect(r.status).toBe(200)
    expect(r.body.authorize_url).toMatch(/^https:\/\/login\.fakeprovider\.test\/authorize\?/)
    expect(r.body.expires_at).toBe(new Date(now.getTime() + 10 * 60_000).toISOString())
    expect(oauthCalls.authorize).toHaveLength(1)
    const seen = oauthCalls.authorize[0]!
    expect(seen.redirect_uri).toBe(`${BASE}${CALLBACK}`)
    expect(seen.capabilities).toEqual(['capture', 'send'])
    expect(seen.settings).toEqual({ client_id: 'c1' })
    const claims = await verifyState(SECRET, seen.state as string, now.getTime())
    expect(claims).toMatchObject({ user_id: e.userId, connector: OAUTH_ID, capabilities: ['capture', 'send'] })
    expect(seen.code_challenge).toBe(await pkceChallenge(await pkceVerifier(SECRET, claims!.nonce)))
    expect(claims!.expires_at).toBe(now.getTime() + 10 * 60_000)
  })

  it('passes the asked capabilities through, deduplicated', async () => {
    const r = await authorize({ connector: OAUTH_ID, capabilities: ['capture', 'capture'] })
    expect(r.status).toBe(200)
    expect(oauthCalls.authorize[0]!.capabilities).toEqual(['capture'])
    const claims = await verifyState(SECRET, oauthCalls.authorize[0]!.state as string, now.getTime())
    expect(claims!.capabilities).toEqual(['capture'])
  })

  it('takes the redirect URI from the request origin when PUBLIC_BASE_URL is unset', async () => {
    config = { ...CONFIG, publicBaseUrl: null }
    const res = await post(
      '/meta/v1/connections/authorize',
      { connector: OAUTH_ID },
      { origin: 'http://localhost:8787' },
    )
    expect(res.status).toBe(200)
    expect(oauthCalls.authorize[0]!.redirect_uri).toBe(`http://localhost:8787${CALLBACK}`)
  })

  const REFUSALS: Array<[string, () => Promise<{ status: number; body: any }>, number, string]> = [
    [
      'an agent',
      async () => {
        const res = await post('/meta/v1/connections/authorize', { connector: OAUTH_ID }, { kind: 'agent' })
        return { status: res.status, body: await res.json() }
      },
      403,
      'user_required',
    ],
    ['a connector that is not installed', () => authorize({ connector: 'nobody' }), 404, 'connector_not_installed'],
    ['a connector without authorize', () => authorize({ connector: 'direct-fixture' }), 422, 'authorize_unsupported'],
    [
      'a capability the connector does not offer',
      () => authorize({ connector: OAUTH_ID, capabilities: ['bulk_send'] }),
      422,
      'capability_not_offered',
    ],
    [
      'the connector’s own refusal',
      async () => {
        oauthCalls.authorizeMode = 'refuse'
        return authorize()
      },
      422,
      'settings_missing',
    ],
    [
      'an authorize that throws',
      async () => {
        oauthCalls.authorizeMode = 'throw'
        return authorize()
      },
      502,
      'connector_failed',
    ],
    [
      'an authorize that answers a shape nobody defined',
      async () => {
        oauthCalls.authorizeMode = 'invalid'
        return authorize()
      },
      502,
      'connector_failed',
    ],
    [
      'an instance without OAUTH_STATE_SECRET or CREDENTIALS_KEY',
      async () => {
        config = null
        return authorize()
      },
      501,
      'provider_not_configured',
    ],
    [
      'both a provider and a connector',
      () => authorize({ provider: 'google', connector: OAUTH_ID }),
      400,
      'validation_error',
    ],
  ]
  it.each(REFUSALS)('refuses %s', async (_name, run, status, code) => {
    const r = await run()
    expect([r.status, r.body.error.code]).toEqual([status, code])
    expect(JSON.stringify(r.body)).not.toContain('secret')
    expect(await rows('connections')).toEqual([])
  })

  it('a refusal of an agent calls no handler, and an unknown connector or capability is refused before authorize runs', async () => {
    await post('/meta/v1/connections/authorize', { connector: OAUTH_ID }, { kind: 'agent' })
    await authorize({ connector: 'nobody' })
    await authorize({ connector: OAUTH_ID, capabilities: ['bulk_send'] })
    expect(oauthCalls.authorize).toEqual([])
  })

  it('is not proposable, with a reason that names the consent screen', () => {
    const meta = proposalMeta(createVibaseRegistry().get('connections.authorize')!)
    expect(meta.eligible).toBe(false)
    expect(meta.reason).toMatch(/consent screen/)
  })

  it('connections.create on an OAuth connector is 422 authorize_required, before the address is read and without calling anything', async () => {
    for (const address of ['ann@example.test', 'not an address']) {
      const res = await post('/meta/v1/connections', { connector: OAUTH_ID, address })
      expect([res.status, ((await res.json()) as any).error.code], address).toEqual([422, 'authorize_required'])
    }
    expect(await rows('connections')).toEqual([])
  })

  it('connections.create on a direct connector is as before', async () => {
    const res = await post('/meta/v1/connections', { connector: 'direct-fixture', address: 'ann@example.test' })
    expect(res.status).toBe(201)
  })
})

describe('group 4: the callback’s order and every refusal (D5, D6)', () => {
  const refusedAs = async (res: Response, code: string) => {
    const r = redirectOf(res)
    expect(r.path).toBe('/app/accounts')
    expect(r.params).toEqual({ status: 'error', code })
  }
  const unchanged = async (run: () => Promise<void>) => {
    const before = await snapshot()
    await run()
    expect(await snapshot()).toEqual(before)
    expect(oauthCalls.connected).toEqual([])
  }
  const forged = async (claims: Record<string, unknown>, secret = SECRET) =>
    signState(secret, { user_id: e.userId, nonce: 'n-1', expires_at: now.getTime() + 60_000, ...claims } as never)
  const withState = async (url: string, state: string) => {
    const u = new URL(url)
    u.searchParams.set('state', state)
    return u.toString()
  }

  it('state_invalid: a missing state, a bad signature, an expired state, and a state of another connector or provider', async () => {
    const good = await trip()
    const u = new URL(good)
    const cases: Array<[string, string]> = [
      [
        'no state',
        (() => {
          const x = new URL(good)
          x.searchParams.delete('state')
          return x.toString()
        })(),
      ],
      ['a flipped signature', await withState(good, `${u.searchParams.get('state')!.slice(0, -2)}AA`)],
      [
        'another secret',
        await withState(good, await forged({ connector: OAUTH_ID, capabilities: ['capture'] }, 'other')),
      ],
      [
        'expired',
        await withState(
          good,
          await forged({ connector: OAUTH_ID, capabilities: ['capture'], expires_at: now.getTime() - 1 }),
        ),
      ],
      ['a Google state (no connector)', await withState(good, await forged({}))],
      [
        'a connector that is not installed',
        await withState(good, await forged({ connector: 'nobody', capabilities: ['capture'] })),
      ],
      [
        'a connector that connects directly',
        await withState(good, await forged({ connector: 'direct-fixture', capabilities: ['capture'] })),
      ],
      [
        'a connector of another provider',
        await withState(good, await forged({ connector: 'other-oauth', capabilities: ['capture'] })),
      ],
      [
        'capabilities the connector does not offer',
        await withState(good, await forged({ connector: OAUTH_ID, capabilities: ['bulk_send'] })),
      ],
    ]
    for (const [name, url] of cases)
      await unchanged(async () =>
        refusedAs(await callback(url), 'state_invalid').catch((err) => {
          throw new Error(`${name}: ${err}`)
        }),
      )
    expect(oauthCalls.complete).toEqual([])
  })

  it('a connector state is refused by Google’s callback, and a Google state by the connector callback', async () => {
    const withGoogle = buildApp({ gmail: true, defaultReturnPath: '/app/accounts' })
    const connectorState = new URL(await trip()).searchParams.get('state')!
    const res = await withGoogle.request(`${BASE}/oauth/callback/google?code=x&state=${connectorState}`, {
      headers: { cookie: cookieOf(e.userId) },
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('<code>state_invalid</code>')
    const googleState = await forged({})
    const crossed = await callback(`${BASE}${CALLBACK}?code=code-1&state=${googleState}`)
    await refusedAs(crossed, 'state_invalid')
    expect(await live()).toEqual([])
  })

  it('consent_denied: the provider’s own error, with no call to the connector', async () => {
    const a = await authorize()
    await unchanged(async () => {
      await refusedAs(await callback(consent(a.body.authorize_url, ANN, { error: 'access_denied' })), 'consent_denied')
    })
    expect(oauthCalls.complete).toEqual([])
  })

  it('exchange_failed: no code', async () => {
    const a = await authorize()
    const u = new URL(consent(a.body.authorize_url, ANN))
    u.searchParams.delete('code')
    await unchanged(async () => refusedAs(await callback(u.toString()), 'exchange_failed'))
    expect(oauthCalls.complete).toEqual([])
  })

  it('connector_failed: a code the provider does not know (the connector refuses it)', async () => {
    const u = new URL(await trip())
    u.searchParams.set('code', 'code-unknown')
    await unchanged(async () => refusedAs(await callback(u.toString()), 'connector_failed'))
  })

  it('session_mismatch: no session, or the session of another person; refused before the code is spent', async () => {
    const url = await trip()
    await unchanged(async () => {
      await refusedAs(await callback(url, { cookie: null }), 'session_mismatch')
      await refusedAs(await callback(url, { cookie: cookieOf(e.user2Id) }), 'session_mismatch')
    })
    expect(oauthCalls.complete).toEqual([])
  })

  it('not_a_member: the person lost connections:write; refused before the connector is called', async () => {
    const url = await trip()
    roles.set(e.userSubject, null)
    await unchanged(async () => refusedAs(await callback(url), 'not_a_member'))
    expect(oauthCalls.complete).toEqual([])
  })

  it('the first failing check wins: a bad session beats a consent error, and a consent error beats a missing code', async () => {
    const a = await authorize()
    const denied = new URL(consent(a.body.authorize_url, ANN, { error: 'access_denied' }))
    await refusedAs(await callback(denied.toString(), { cookie: null }), 'session_mismatch')
    await refusedAs(await callback(denied.toString()), 'consent_denied')
    // An invalid state beats everything, whatever else is wrong with the request.
    denied.searchParams.set('state', 'garbage')
    await refusedAs(await callback(denied.toString(), { cookie: null }), 'state_invalid')
  })

  it('connector_failed for a refusal: its code is logged, never put in the redirect or the page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const url = await trip()
    oauthCalls.completeMode = 'refuse'
    await unchanged(async () => {
      const res = await callback(url)
      await refusedAs(res, 'connector_failed')
      expect(res.headers.get('location')).not.toContain('scope_missing')
    })
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n')
    expect(logged).toContain(OAUTH_ID)
    expect(logged).toContain('scope_missing')
    expect(logged).not.toContain('no mail scope')
    // With no return page, the built-in page says the fixed text and names no provider body or code of the connector.
    const bare = buildApp({ defaultReturnPath: null })
    const page = await callback(url, { via: bare })
    expect(page.status).toBe(502)
    const html = await page.text()
    expect(html).toContain('<code>connector_failed</code>')
    expect(html).not.toContain('scope_missing')
    expect(html).not.toMatch(/google|gmail/i)
  })

  it('connector_failed for a throw: the error’s class name is logged, never its message', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const url = await trip()
    oauthCalls.completeMode = 'throw'
    await unchanged(async () => {
      const res = await callback(url)
      await refusedAs(res, 'connector_failed')
      expect(res.headers.get('location')).not.toContain('secret')
    })
    const logged = error.mock.calls.map((c) => c.join(' ')).join('\n')
    expect(logged).toContain('Error')
    expect(logged).not.toContain('access_token')
    expect(logged).not.toContain('secret')
  })

  it.each([
    ['an answer with no credential', 'no_credential'],
    ['an answer whose account has no valid address', 'ok'],
  ])('connector_failed for %s', async (_name, mode) => {
    const account = mode === 'ok' ? { ...ANN, address: 'not an address' } : ANN
    const url = await trip(account)
    oauthCalls.completeMode = mode as never
    await unchanged(async () => refusedAs(await callback(url), 'connector_failed'))
  })

  it('connector_failed for a grant the connector answers outside what was asked', async () => {
    const url = await trip()
    oauthCalls.grant = ['bulk_send']
    await unchanged(async () => refusedAs(await callback(url), 'connector_failed'))
  })

  it('#1162 (CHN211 D25): a connection of another provider capturing the address does not refuse; the mailbox is the provider’s account', async () => {
    const own = await e.insert('identities', { kind: 'email', value: 'ann@example.test', contact_id: null, own: true })
    await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('directp')").run()
    await e.insert('connections', {
      provider: 'directp',
      connector: 'direct-fixture',
      capabilities: ['capture'],
      account_id: 'd-ann',
      identity_id: own.id,
      owner_id: e.userId,
      status: 'active',
      granted_scopes: [],
      connected_at: '2026-12-01T08:00:00.000Z',
    })
    const res = await callback(await trip())
    expect(redirectOf(res).params).toMatchObject({ status: 'connected' })
  })

  it('capture_owned: another live connection already captures the address; no credential is written', async () => {
    const own = await e.insert('identities', { kind: 'email', value: 'ann@example.test', contact_id: null, own: true })
    await e.d1!.prepare(`insert or ignore into connection_providers (provider) values ('${OAUTH_PROVIDER}')`).run()
    await e.insert('connections', {
      provider: OAUTH_PROVIDER, // #1162 (CHN211 D25): the guard is per provider
      connector: 'direct-fixture',
      capabilities: ['capture'],
      account_id: 'd-ann',
      identity_id: own.id,
      owner_id: e.userId,
      status: 'active',
      granted_scopes: [],
      connected_at: '2026-12-01T08:00:00.000Z',
    })
    const url = await trip()
    const insert = vi.spyOn(e.credentials!, 'insert')
    await unchanged(async () => refusedAs(await callback(url), 'capture_owned'))
    expect(insert).not.toHaveBeenCalled()
  })

  it.each(['queued', 'running'])(
    'purge_in_progress: a %s purge of the account; no credential is written',
    async (status) => {
      await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('oauthfix')").run()
      const named = uuidv7()
      await e.insert('connections', {
        id: named,
        identity_id: (await seedIdentity()).id,
        provider: 'oauthfix',
        connector: OAUTH_ID,
        capabilities: ['capture'],
        account_id: 'other',
        owner_id: e.userId,
        status: 'active',
        granted_scopes: [],
        connected_at: '2026-12-01T08:00:00.000Z',
        deleted_at: '2026-12-01T09:00:00.000Z',
      })
      await e.insert('connection_purges', {
        id: uuidv7(),
        provider: 'oauthfix',
        account_id: ANN.account_id,
        connection_id: named,
        mailbox: 'ann@example.test',
        status,
        progress: {},
        created_by: e.userId,
      })
      const url = await trip()
      const insert = vi.spyOn(e.credentials!, 'insert')
      await unchanged(async () => refusedAs(await callback(url), 'purge_in_progress'))
      expect(insert).not.toHaveBeenCalled()
    },
  )

  it('the table holds a sentence for connector_failed that names no provider', () => {
    expect(CONNECT_ERROR_TEXT.connector_failed).toBeTruthy()
    expect(CONNECT_ERROR_TEXT.connector_failed).not.toMatch(/google|gmail/i)
  })

  it('a connection’s unit that fails late leaves nothing: no connection, identity, event or credential', async () => {
    const url = await trip()
    await e
      .d1!.prepare(
        "create trigger fault_late before insert on connection_providers begin select raise(abort, 'injected fault'); end",
      )
      .run()
    try {
      await unchanged(async () => refusedAs(await callback(url), 'temporarily_unavailable'))
    } finally {
      await e.d1!.prepare('drop trigger if exists fault_late').run()
    }
  })
})

describe('group 6: the reconnect path (D7, planner decision 2)', () => {
  const connect = async (account: FakeAccount = ANN, as = e.userId, body?: Record<string, unknown>) =>
    callback(await trip(account, as, body), { as })
  const ok = (res: Response) => {
    const r = redirectOf(res)
    expect(r.params.status, JSON.stringify(r)).toBe('connected')
    return r.params.connection_id!
  }

  it('a second callback for the same connector and account updates that connection and creates none', async () => {
    const id = ok(await connect())
    await e.update('connections', id, { status: 'reauth_required', owner_id: e.user2Id })
    const first = await creds()
    expect(first).toHaveLength(1)
    const again = ok(
      await connect({ ...ANN, address: 'ann@example.test' }, e.userId, {
        connector: OAUTH_ID,
        capabilities: ['capture'],
      }),
    )
    expect(again).toBe(id)
    const all = await live()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({
      id,
      status: 'active',
      owner_id: e.userId,
      capabilities: ['capture'],
      provider: OAUTH_PROVIDER,
      connector: OAUTH_ID,
    })
    // The new credential is in, the older one out; it opens under the key to what the connector answered.
    const stored = await creds()
    expect(stored).toHaveLength(1)
    expect(stored[0]!.id).not.toBe(first[0]!.id)
    expect(stored[0]).toMatchObject({ connection_id: id, created_by: e.userId })
    expect(JSON.parse(await openToken(KEY_BYTES, stored[0]!.sealed as string))).toMatchObject({
      refresh_token: expect.stringContaining('rt-acct-ann-code-'),
    })
    const types = (await resourceEvents()).map((x) => x.type)
    expect(types.filter((t) => t === 'connection.created')).toHaveLength(1)
    expect(types.filter((t) => t === 'connection.updated')).toHaveLength(1)
    // connected ran after both, with the same shape (planner decision 2).
    expect(oauthCalls.connected).toHaveLength(2)
    expect(oauthCalls.connected[1]).toEqual({
      id,
      account_id: ANN.account_id,
      address: 'ann@example.test',
      capabilities: ['capture'],
    })
  })

  // [[CHN1163]] group 3 (D32, 1163.3): a reconnect keeps the connection's own identity, the owner's corrected address included; `complete`'s address is used only at the first connect.
  describe('CHN1163 D32: a reconnect keeps the connection’s address', () => {
    const correct = (id: string, address: string) =>
      app.request(`${BASE}/meta/v1/connections/${id}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token(e.userId, ['connections:read', 'connections:write'])}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ address }),
      })
    const identityValue = async (identityId: unknown) =>
      (await rows('identities')).find((r) => r.id === identityId)!.value

    it('a first connect takes the address complete answers', async () => {
      const id = ok(await connect())
      expect(await identityValue((await live()).find((c) => c.id === id)!.identity_id)).toBe('ann@example.test')
    })

    it('after the owner corrected the address, a reconnect through complete’s alias keeps the identity, the hook is told the kept address, and no identity is made for the alias', async () => {
      const id = ok(await connect())
      expect((await correct(id, 'real.name@example.test')).status).toBe(200)
      const kept = (await live())[0]!.identity_id
      const identities = (await rows('identities')).length
      ok(await connect())
      expect((await live())[0]!.identity_id).toBe(kept)
      expect(await identityValue(kept)).toBe('real.name@example.test')
      expect((await rows('identities')).length).toBe(identities)
      expect(oauthCalls.connected.at(-1)).toMatchObject({ id, address: 'real.name@example.test' })
    })

    it('the capture guard on a reconnect checks the kept address: a same-provider connection holding the alias does not refuse it', async () => {
      const id = ok(await connect())
      const alias = (await live())[0]!.identity_id
      expect((await correct(id, 'real.name@example.test')).status).toBe(200)
      await e.d1!.prepare(`insert or ignore into connection_providers (provider) values ('${OAUTH_PROVIDER}')`).run()
      await e.insert('connections', {
        provider: OAUTH_PROVIDER,
        connector: 'direct-fixture',
        capabilities: ['capture'],
        account_id: 'd-alias',
        identity_id: alias,
        owner_id: e.userId,
        status: 'active',
        granted_scopes: [],
        connected_at: '2026-12-01T08:00:00.000Z',
      })
      expect(ok(await connect())).toBe(id)
      expect((await live()).find((c) => c.id === id)).toMatchObject({ status: 'active' })
    })
  })

  // #1176: the real reconnect (the connection errored, a Gmail connection holds the alias, the owner corrected the address): the SAME connection row is updated, none is created or deleted.
  describe('#1176: a reconnect of a corrected, errored connection updates it in place', () => {
    it('keeps the connection id, its corrected address and its row count, with a Gmail connection on the alias', async () => {
      const id = ok(await connect())
      const alias = (await live())[0]!.identity_id
      await e.d1!.prepare(`insert or ignore into connection_providers (provider) values ('google')`).run()
      await e.insert('connections', {
        provider: 'google',
        account_id: 'g-alias',
        identity_id: alias,
        owner_id: e.userId,
        status: 'active',
        granted_scopes: [],
        connected_at: '2026-12-01T08:00:00.000Z',
      })
      const patch = await app.request(`${BASE}/meta/v1/connections/${id}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token(e.userId, ['connections:read', 'connections:write'])}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ address: 'real.name@example.test' }),
      })
      expect(patch.status).toBe(200)
      await hostFor({ id: OAUTH_ID, provider: { id: OAUTH_PROVIDER } }).setStatus(
        id,
        'reauth_required',
        'oauth_grant_invalid',
      )
      const before = (await rows('connections')).length
      expect(ok(await connect())).toBe(id)
      const all = await rows('connections')
      expect(all.length).toBe(before)
      expect(all.filter((r) => r.deleted_at === null).map((r) => r.id)).toContain(id)
      const mine = all.find((r) => r.id === id)!
      expect(mine.status).toBe('active')
      expect((await rows('identities')).find((r) => r.id === mine.identity_id)!.value).toBe('real.name@example.test')
    })
  })

  // [[CHN1150]] group 6 (D5): a reconnect clears the reason a connector stored, in the connect unit.
  describe('CHN1150 D5: the reconnect clears the stored reason', () => {
    const reasoned = async () => {
      const id = ok(await connect())
      await hostFor({ id: OAUTH_ID, provider: { id: OAUTH_PROVIDER } }).setStatus(
        id,
        'reauth_required',
        'oauth_grant_invalid',
      )
      // a calendar-like second stream row with an error of its own, to see which rows the clear reaches
      await e.insert('connection_sync_streams', {
        connection_id: id,
        stream: 'calendar',
        last_error_code: 'other_code',
        last_error_at: '2026-12-01T00:00:00.000Z',
      })
      const streams = async () =>
        (await rows('connection_sync_streams')).filter((r) => r.connection_id === id) as Array<Record<string, unknown>>
      expect((await streams()).find((r) => r.stream === 'mail')).toMatchObject({
        last_error_code: 'oauth_grant_invalid',
      })
      return { id, streams }
    }

    it('a connect-mode reconnect leaves the connection active with no stored code, on every stream row', async () => {
      const { id, streams } = await reasoned()
      ok(await connect())
      expect((await live()).find((c) => c.id === id)).toMatchObject({ status: 'active' })
      for (const r of await streams()) expect(r).toMatchObject({ last_error_code: null, last_error_at: null })
      expect((await streams()).map((r) => r.stream).sort()).toEqual(['calendar', 'mail'])
    })

    it('a reconnect refused by a later step (capture_owned) leaves the reason in place', async () => {
      const { id, streams } = await reasoned()
      const identityId = (await live())[0]!.identity_id
      await e.d1!.prepare(`insert or ignore into connection_providers (provider) values ('${OAUTH_PROVIDER}')`).run()
      await e.insert('connections', {
        provider: OAUTH_PROVIDER, // #1162 (CHN211 D25): the guard is per provider
        connector: 'direct-fixture',
        capabilities: ['capture'],
        account_id: 'd-ann',
        identity_id: identityId,
        owner_id: e.userId,
        status: 'active',
        granted_scopes: [],
        connected_at: '2026-12-01T08:00:00.000Z',
      })
      expect(redirectOf(await connect()).params).toEqual({ status: 'error', code: 'capture_owned' })
      expect((await live()).find((c) => c.id === id)).toMatchObject({ status: 'reauth_required' })
      expect((await streams()).find((r) => r.stream === 'mail')).toMatchObject({
        last_error_code: 'oauth_grant_invalid',
      })
    })

    it('a first connect (no live row) writes no stream row', async () => {
      ok(await connect())
      expect(await rows('connection_sync_streams')).toEqual([])
    })
  })

  it('a first connect writes the connection, the own identity, one credential and connection.created, and runs connected once, after the commit', async () => {
    const id = ok(await connect())
    expect(await live()).toHaveLength(1)
    const c = (await live())[0]!
    expect(c).toMatchObject({
      id,
      provider: OAUTH_PROVIDER,
      connector: OAUTH_ID,
      account_id: ANN.account_id,
      owner_id: e.userId,
      created_by: e.userId,
      status: 'active',
      capabilities: ['capture', 'send'],
      contact_creation: 'sent',
    })
    const ident = (await rows('identities')).find((i) => i.id === c.identity_id)!
    expect(ident).toMatchObject({ kind: 'email', value: 'ann@example.test', own: true })
    expect(await creds()).toHaveLength(1)
    expect((await resourceEvents()).map((x) => x.type)).toEqual(['connection.created'])
    expect(oauthCalls.connected).toEqual([
      { id, account_id: ANN.account_id, address: 'ann@example.test', capabilities: ['capture', 'send'] },
    ])
    // After the commit: the host's own connection list already holds it.
    expect(oauthCalls.connectedSaw).toEqual([[expect.objectContaining({ id, account_id: ANN.account_id })]])
  })

  it('complete got the code, the same redirect URI and the verifier derived from the state’s nonce', async () => {
    const url = await trip()
    const state = new URL(url).searchParams.get('state')!
    ok(await callback(url))
    const seen = oauthCalls.complete[0]!
    expect(seen.code).toBe(new URL(url).searchParams.get('code'))
    expect(seen.redirect_uri).toBe(`${BASE}${CALLBACK}`)
    const claims = await verifyState(SECRET, state, now.getTime())
    expect(seen.code_verifier).toBe(await pkceVerifier(SECRET, claims!.nonce))
    expect(seen.capabilities).toEqual(['capture', 'send'])
  })

  it('reconnecting a connection that captures the address succeeds: the guard ignores the connection itself', async () => {
    ok(await connect())
    expect((await live())[0]!.capabilities).toContain('capture')
    ok(await connect())
    expect(await live()).toHaveLength(1)
    expect((await resourceEvents()).map((x) => x.type)).toEqual(['connection.created', 'connection.updated'])
  })

  it('and still refuses another connection that captures the address', async () => {
    const id = ok(await connect())
    const identityId = (await live())[0]!.identity_id
    await e.d1!.prepare(`insert or ignore into connection_providers (provider) values ('${OAUTH_PROVIDER}')`).run()
    await e.insert('connections', {
      provider: OAUTH_PROVIDER, // #1162 (CHN211 D25): the guard is per provider
      connector: 'direct-fixture',
      capabilities: ['capture'],
      account_id: 'd-ann',
      identity_id: identityId,
      owner_id: e.userId,
      status: 'active',
      granted_scopes: [],
      connected_at: '2026-12-01T08:00:00.000Z',
    })
    const before = await snapshot()
    const res = await connect()
    expect(redirectOf(res).params).toEqual({ status: 'error', code: 'capture_owned' })
    expect(await snapshot()).toEqual(before)
    expect((await live()).find((c) => c.id === id)).toBeDefined()
  })

  it('an account live under this provider but another connector is never reconnected: connector_failed, nothing written, no credential attempted, connected never runs (211.35)', async () => {
    await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('oauthfix')").run()
    await e.insert('connections', {
      identity_id: (await seedIdentity()).id,
      provider: OAUTH_PROVIDER,
      connector: 'other-oauth',
      capabilities: ['send'],
      account_id: ANN.account_id,
      owner_id: e.userId,
      status: 'active',
      granted_scopes: [],
      connected_at: '2026-12-01T08:00:00.000Z',
    })
    const url = await trip()
    const before = await snapshot()
    const insert = vi.spyOn(e.credentials!, 'insert')
    const res = await callback(url)
    expect(redirectOf(res).params).toEqual({ status: 'error', code: 'connector_failed' })
    expect(await snapshot()).toEqual(before)
    expect(insert).not.toHaveBeenCalled()
    expect(oauthCalls.connected).toEqual([])
  })

  it('the same account_id on another provider’s connection, and a deleted connection of this one, each get a new connection', async () => {
    await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('directp')").run()
    const other = await e.insert('connections', {
      identity_id: (await seedIdentity()).id,
      provider: 'directp',
      connector: 'direct-fixture',
      capabilities: ['send'],
      account_id: ANN.account_id,
      owner_id: e.userId,
      status: 'active',
      granted_scopes: [],
      connected_at: '2026-12-01T08:00:00.000Z',
    })
    const first = ok(await connect())
    expect(first).not.toBe(other.id)
    expect(await live()).toHaveLength(2)
    await e.update('connections', first, { deleted_at: '2026-12-01T09:00:00.000Z' })
    const second = ok(await connect())
    expect(second).not.toBe(first)
    expect((await rows('connections')).find((c) => c.id === first)).toMatchObject({
      deleted_at: '2026-12-01T09:00:00.000Z',
    })
    expect((await live()).map((c) => c.id).sort()).toEqual([other.id, second].sort())
  })

  it('drift: the connection deleted between plan and commit aborts the unit and takes the new credential back', async () => {
    const id = ok(await connect())
    const url = await trip()
    const before = (await creds()).map((r) => r.id)
    const racing = buildApp({
      credentials: {
        ...e.credentials!,
        insert: async (row) => {
          await e.credentials!.insert(row)
          e.betweenPlanAndCommit(async () => {
            await e.update('connections', id, { deleted_at: '2026-12-01T09:30:00.000Z' })
          })
        },
      },
    })
    const res = await callback(url, { via: racing })
    expect(redirectOf(res).params.status).toBe('error')
    expect((await creds()).map((r) => r.id)).toEqual(before)
    expect(await live()).toEqual([])
    expect(oauthCalls.connected).toHaveLength(1)
  })

  it('drift: another connection taking capture of the address between plan and commit refuses capture_owned and writes nothing', async () => {
    const id = ok(await connect())
    const identityId = (await live())[0]!.identity_id
    await e.d1!.prepare(`insert or ignore into connection_providers (provider) values ('${OAUTH_PROVIDER}')`).run()
    const url = await trip()
    let atHook: Awaited<ReturnType<typeof snapshot>> | undefined
    const racing = buildApp({
      credentials: {
        ...e.credentials!,
        insert: async (row) => {
          await e.credentials!.insert(row)
          e.betweenPlanAndCommit(async () => {
            await e.insert('connections', {
              provider: OAUTH_PROVIDER, // #1162 (CHN211 D25): the guard is per provider
              connector: 'direct-fixture',
              capabilities: ['capture'],
              account_id: 'd-race',
              identity_id: identityId,
              owner_id: e.userId,
              status: 'active',
              granted_scopes: [],
              connected_at: '2026-12-01T08:00:00.000Z',
            })
            atHook = await snapshot()
          })
        },
      },
    })
    const res = await callback(url, { via: racing })
    expect(redirectOf(res).params).toEqual({ status: 'error', code: 'capture_owned' })
    const after = await snapshot()
    expect(after.connections).toBe(atHook!.connections)
    expect(after.events).toBe(atHook!.events)
    expect(after.credentials).toEqual(atHook!.credentials.slice(0, -1))
    expect((await live()).find((c) => c.id === id)).toMatchObject({ status: 'active' })
  })
})
