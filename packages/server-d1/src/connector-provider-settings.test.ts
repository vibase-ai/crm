import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { uuidv7 } from '@vibase/storage'
import { nodeStreams } from '@vibase/api/test/streams'
import { connectorHostPortsFor } from './compose.js'
import { INSTANCE, SETTINGS_URL, openSettingsKit, request, type SettingsKit } from './test/connector-settings-kit.js'

// [[CHN1125]] ([[CHN213]] D12): the owner's route for an installed kit provider's settings, `/connector-settings/<provider>` and its index `/connector-settings`, on the composed Worker with real Better Auth
// tokens and a real control D1. Groups 1 to 6 of the charter.
let k: SettingsKit
beforeAll(async () => {
  k = await openSettingsKit()
}, 30_000)
afterAll(() => k?.dispose())
beforeEach(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  await k.reset()
})

const acme = defineProvider({
  id: 'acme',
  settings: [
    { name: 'api_key', secret: true, required: true },
    { name: 'region', required: true },
    {
      name: 'label',
      check: (v: string) => (v === 'forbidden' ? 'label: that label is not allowed' : undefined),
    },
    { name: 'signing_secret', secret: true },
  ],
})
const quiet = defineProvider({ id: 'quiet' })
const connector = (id: string, provider: ReturnType<typeof defineProvider>) =>
  defineConnector({
    id,
    provider,
    channels: ['email'],
    capabilities: ['capture'],
    connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
  })
const acmeMail = connector('acme-mail', acme)
const acmeDms = connector('acme-dms', acme)
const quietMail = connector('quiet-mail', quiet)
// A kit provider that declares the id Gmail's own route owns.
const gmailLike = defineProvider({ id: 'gmail', settings: [{ name: 'k', secret: true }] })

const worker = (connectors: unknown[] = [acmeMail, acmeDms, quietMail]) => k.compose({}, { connectors } as never)
const owner = async () => (await k.person('owner')).session()

const KEY = { api_key: 'sk-live-PLAINTEXT-123' }
const GOOD = { settings: { region: 'eu', label: 'main' }, secrets: { ...KEY, signing_secret: 'whsec-PLAINTEXT-456' } }
const SECRETS = [GOOD.secrets.api_key, GOOD.secrets.signing_secret]

const stored = () =>
  k.controlSql('select connector, name, value, secret, key_version from connector_settings order by name')
const audits = () =>
  k.controlSql(
    "select actor_id, action, target_type, target_id, detail from control_audit where action like 'connector_settings.%' order by rowid",
  )
const put = (w: ReturnType<typeof worker>, token: string, body: unknown, provider = 'acme') =>
  request(w, 'PUT', `/connector-settings/${provider}`, { token, body })
const get = (w: ReturnType<typeof worker>, token: string, provider = 'acme') =>
  request(w, 'GET', `/connector-settings/${provider}`, { token })
const entry = (view: any, name: string) => view.settings.find((s: any) => s.name === name)

describe('group 1: the route on the real port', () => {
  it('PUT stores them (the secret sealed, the plain value plain); GET answers them with a secret as set and no value; the host reads them unsealed; DELETE clears them', async () => {
    const w = worker()
    const token = await owner()
    const res = await put(w, token, GOOD)
    expect([res.status, res.text]).toEqual([200, expect.any(String)])
    expect(res.body.provider).toBe('acme')
    expect(res.body.connectors).toEqual(['acme-dms', 'acme-mail'])

    const rows = await stored()
    expect(rows.map((r: any) => [r.connector, r.name, r.secret])).toEqual([
      ['acme', 'api_key', 1],
      ['acme', 'label', 0],
      ['acme', 'region', 0],
      ['acme', 'signing_secret', 1],
    ])
    expect(rows.find((r: any) => r.name === 'region').value).toBe('eu')
    for (const secret of SECRETS) expect(JSON.stringify(rows)).not.toContain(secret)
    expect(rows.find((r: any) => r.name === 'api_key').key_version).toBe(1)

    const view = await get(w, token)
    expect(view.status).toBe(200)
    expect(entry(view.body, 'api_key')).toEqual({
      name: 'api_key',
      secret: true,
      required: true,
      set: true,
      value: null,
    })
    expect(entry(view.body, 'region')).toEqual({
      name: 'region',
      secret: false,
      required: true,
      set: true,
      value: 'eu',
    })
    expect(view.body.configured).toBe(true)

    // The production builder, keyed by the provider id, unseals.
    const ports = connectorHostPortsFor({ CONTROL_DB: k.w.control, CREDENTIALS_KEY: INSTANCE.CREDENTIALS_KEY } as never)
    expect(await ports.settings('acme')).toEqual({
      api_key: GOOD.secrets.api_key,
      signing_secret: GOOD.secrets.signing_secret,
      region: 'eu',
      label: 'main',
    })

    const del = await request(w, 'DELETE', '/connector-settings/acme', { token })
    expect(del.status).toBe(200)
    expect(await stored()).toEqual([])
    expect(await ports.settings('acme')).toEqual({})
    expect(entry(del.body, 'api_key').set).toBe(false)
    expect(del.body.configured).toBe(false)
  })

  it('each write is one batch with its audit row, naming setting names and never a value', async () => {
    const w = worker()
    const token = await owner()
    const batches: number[] = []
    const control = k.w.control
    const realBatch = control.batch.bind(control)
    control.batch = ((b: unknown[]) => (batches.push(b.length), realBatch(b as never))) as never
    try {
      await put(w, token, GOOD)
      await request(w, 'DELETE', '/connector-settings/acme', { token })
    } finally {
      control.batch = realBatch as never
    }
    expect(batches.length).toBe(2)
    const log = await audits()
    expect(log.map((a: any) => [a.action, a.target_type, a.target_id])).toEqual([
      ['connector_settings.updated', 'connector', 'acme'],
      ['connector_settings.deleted', 'connector', 'acme'],
    ])
    expect(JSON.parse(log[0].detail)).toEqual({
      set: ['region', 'label'],
      cleared: [],
      secrets_replaced: ['api_key', 'signing_secret'],
    })
  })

  it('an omitted secret is kept, an omitted plain setting is cleared', async () => {
    const w = worker()
    const token = await owner()
    await put(w, token, GOOD)
    const res = await put(w, token, { settings: { region: 'us' } })
    expect(res.status, res.text).toBe(200)
    const rows = await stored()
    expect(rows.map((r: any) => r.name)).toEqual(['api_key', 'region', 'signing_secret'])
    expect(rows.find((r: any) => r.name === 'region').value).toBe('us')
  })
})

describe('group 2: the index', () => {
  it('lists exactly the installed kit providers that declare settings, with their connectors, definitions and set state', async () => {
    const w = worker()
    const token = await owner()
    await put(w, token, { settings: { region: 'eu' }, secrets: KEY })
    const res = await request(w, 'GET', '/connector-settings', { token })
    expect(res.status).toBe(200)
    expect(res.body.providers.map((p: any) => p.provider)).toEqual(['acme'])
    const [p] = res.body.providers
    expect(p.connectors).toEqual(['acme-dms', 'acme-mail'])
    expect(p.settings).toEqual([
      { name: 'api_key', secret: true, required: true, set: true, value: null },
      { name: 'region', secret: false, required: true, set: true, value: 'eu' },
      { name: 'label', secret: false, required: false, set: false, value: null },
      { name: 'signing_secret', secret: true, required: false, set: false, value: null },
    ])
    expect(res.text).not.toContain(KEY.api_key)
  })

  it('a provider with no settings and Gmail are absent; nothing installed with settings is an empty list', async () => {
    const token = await owner()
    const none = await request(worker([quietMail]), 'GET', '/connector-settings', { token })
    expect([none.status, none.body]).toEqual([200, { providers: [] }])
    const bare = await request(worker([]), 'GET', '/connector-settings', { token })
    expect([bare.status, bare.body]).toEqual([200, { providers: [] }])
  })
})

describe('group 3: access', () => {
  const PATHS = ['/connector-settings', '/connector-settings/acme'] as const
  const METHODS = ['GET', 'PUT', 'DELETE'] as const
  const callers: Record<string, () => Promise<{ token?: string; headers?: Record<string, string> }>> = {
    'no bearer': async () => ({}),
    'an invalid bearer': async () => ({ token: 'aaaa.bbbb.cccc' }),
    'an API key': async () => ({ token: k.apiKey }),
    'an agent account’s session': async () => ({ token: await (await k.agentAccount(['contacts:read'])).session() }),
    'a member’s session': async () => ({ token: await (await k.person('member')).session() }),
    'the owner, naming another organisation': async () => ({
      token: await owner(),
      headers: { 'x-organization-id': uuidv7() },
    }),
    'the owner’s session': async () => ({ token: await owner() }),
  }
  const EXPECTED: Record<string, [number, string | undefined]> = {
    'no bearer': [401, 'unauthenticated'],
    'an invalid bearer': [401, 'unauthenticated'],
    'an API key': [403, 'user_required'],
    'an agent account’s session': [403, 'user_required'],
    'a member’s session': [403, 'owner_required'],
    'the owner, naming another organisation': [403, 'organization_forbidden'],
    'the owner’s session': [200, undefined],
  }
  describe.each(Object.keys(EXPECTED))('%s', (name) => {
    it.each(
      PATHS.flatMap((p) =>
        METHODS.filter((m) => p !== '/connector-settings' || m === 'GET').map((m) => [m, p] as const),
      ),
    )('%s %s answers the Gmail route’s status and code; a refusal reads and writes nothing', async (method, path) => {
      const who = await callers[name]!()
      const w = worker()
      k.settingsStatements.length = 0
      const res = await request(w, method, path, {
        ...who,
        ...(method === 'PUT' ? { body: GOOD } : {}),
      })
      const [status, code] = EXPECTED[name]!
      expect([res.status, res.body?.error?.code], res.text).toEqual([status, code])
      if (status !== 200) {
        expect(k.settingsStatements).toEqual([])
        expect([await stored(), await audits()]).toEqual([[], []])
      }
    })
  })
  it('the index answers 404 to a method it has not (no PUT or DELETE on /connector-settings)', async () => {
    const token = await owner()
    for (const method of ['PUT', 'DELETE', 'POST'] as const) {
      const res = await request(worker(), method, '/connector-settings', { token })
      expect([res.status, res.body?.error?.code], method).toEqual([404, 'not_found'])
    }
  })
})

describe('group 4: refusals', () => {
  const refused = async (body: unknown, status: number, code: string, raw?: string, contentType?: string) => {
    const w = worker()
    const token = await owner()
    const res = await request(w, 'PUT', '/connector-settings/acme', {
      token,
      ...(raw === undefined ? { body } : { raw }),
      ...(contentType ? { headers: { 'content-type': contentType } } : {}),
    })
    expect([res.status, res.body?.error?.code], res.text).toEqual([status, code])
    expect([await stored(), await audits()]).toEqual([[], []])
    return res
  }

  it.each([
    ['GET', 'not installed', 'nope'],
    ['PUT', 'not installed', 'nope'],
    ['DELETE', 'not installed', 'nope'],
    ['GET', 'installed with no settings', 'quiet'],
    ['PUT', 'installed with no settings', 'quiet'],
    ['DELETE', 'installed with no settings', 'quiet'],
  ])('%s of a provider %s is 404 not_found and writes nothing', async (method, _why, provider) => {
    const token = await owner()
    const res = await request(worker(), method, `/connector-settings/${provider}`, {
      token,
      ...(method === 'PUT' ? { body: GOOD } : {}),
    })
    expect([res.status, res.body.error.code]).toEqual([404, 'not_found'])
    expect([await stored(), await audits()]).toEqual([[], []])
  })

  it('an unknown setting name is 400 validation_error', async () => {
    await refused({ settings: { ...GOOD.settings, bogus: 'x' }, secrets: KEY }, 400, 'validation_error')
  })
  it('a secret named among the plain settings, and a plain one among the secrets, is 400', async () => {
    await refused({ settings: { ...GOOD.settings, api_key: 'x' } }, 400, 'validation_error')
    await refused({ settings: GOOD.settings, secrets: { ...KEY, region: 'x' } }, 400, 'validation_error')
  })
  it.each([
    ['a required plain setting missing', { settings: {}, secrets: KEY }, ['region']],
    ['a required secret missing on the first write', { settings: { region: 'eu' } }, ['api_key']],
    ['an empty required plain setting', { settings: { region: '  ' }, secrets: KEY }, ['region']],
  ])('%s: 400 naming the setting', async (_n, body, missing) => {
    const res = await refused(body, 400, 'validation_error')
    expect(res.body.error.details.map((d: any) => d.setting)).toEqual(missing)
  })
  it('a setting whose own check refuses: its message, naming the setting and not the value', async () => {
    const res = await refused({ settings: { region: 'eu', label: 'forbidden' }, secrets: KEY }, 400, 'validation_error')
    expect(res.body.error.details).toEqual([{ setting: 'label', message: 'label: that label is not allowed' }])
    expect(res.text).not.toContain(KEY.api_key)
  })
  it.each([
    ['not JSON', undefined, '{nope'],
    ['an array', undefined, '[1]'],
    ['a number for a setting', { settings: { region: 5 } }, undefined],
    ['a string for a secret group', { settings: { region: 'eu' }, secrets: 'x' }, undefined],
    ['an extra top-level key', { settings: { region: 'eu' }, secrets: KEY, confirm_reconnect: true }, undefined],
  ])('a body that is %s is 400 validation_error', async (_n, body, raw) => {
    await refused(body, 400, 'validation_error', raw)
  })
  it('a body that is not JSON by media type is 415', async () => {
    await refused(undefined, 415, 'unsupported_media_type', '{}', 'text/plain')
  })
  it('writing a secret with no CREDENTIALS_KEY is 409 instance_keys_missing and writes nothing', async () => {
    const w = k.compose({ CREDENTIALS_KEY: undefined }, { connectors: [acmeMail] } as never)
    const res = await request(w, 'PUT', '/connector-settings/acme', { token: await owner(), body: GOOD })
    expect([res.status, res.body.error.code]).toEqual([409, 'instance_keys_missing'])
    expect([await stored(), await audits()]).toEqual([[], []])
  })
})

describe('group 5: no secret leaves the store', () => {
  it('no answer, refusal, log line or audit row holds a secret’s plaintext or its sealed text', async () => {
    const logs: string[] = []
    for (const m of ['log', 'info', 'warn', 'error'] as const)
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')))
    const w = worker()
    const token = await owner()
    const answers = [
      await put(w, token, GOOD),
      await put(w, token, { settings: { region: 'eu', label: 'forbidden' }, secrets: { api_key: 'sk-REFUSED-999' } }),
      await put(w, token, { settings: { bogus: 1 }, secrets: { api_key: 'sk-REFUSED-999' } }),
      await get(w, token),
      await request(w, 'GET', '/connector-settings', { token }),
      await request(w, 'GET', '/connector-settings/nope', { token }),
    ]
    const sealed = (await stored()).filter((r: any) => r.secret === 1).map((r: any) => r.value as string)
    expect(sealed.length).toBe(2)
    const everything = JSON.stringify([answers.map((a) => a.text), logs, await audits()])
    for (const s of [...SECRETS, 'sk-REFUSED-999', ...sealed]) expect(everything).not.toContain(s)
  })
})

describe('group 6: Gmail unchanged', () => {
  it('with a kit provider installed, /connector-settings/gmail is still Gmail’s route (its view, its refusals)', async () => {
    const w = k.compose({}, { connectors: [acmeMail, connector('gmail-like', gmailLike)] } as never)
    const token = await owner()
    const res = await request(w, 'GET', SETTINGS_URL, { token })
    expect(res.status).toBe(200)
    expect(res.body.connector).toBe('gmail')
    expect(res.body.secrets).toBeDefined()
    const bad = await request(w, 'PUT', SETTINGS_URL, { token, body: { settings: { k: 'x' } } })
    expect([bad.status, bad.body.error.code]).toEqual([400, 'validation_error'])
  })
  it('a kit provider declaring the id gmail is not listed in the index and writes nothing under gmail', async () => {
    const w = k.compose({}, { connectors: [acmeMail, connector('gmail-like', gmailLike)] } as never)
    const token = await owner()
    const idx = await request(w, 'GET', '/connector-settings', { token })
    expect(idx.body.providers.map((p: any) => p.provider)).toEqual(['acme'])
    await request(w, 'PUT', SETTINGS_URL, {
      token,
      body: { settings: { client_id: 'x.apps.googleusercontent.com' }, secrets: { client_secret: 'sec' } },
    })
    expect((await stored()).every((r: any) => r.connector === 'gmail')).toBe(true)
  })
})

describe('CORS on the kit provider route (decision 1125.19)', () => {
  const preflight = (wk: ReturnType<typeof worker>, path: string, method: string) =>
    request(wk, 'OPTIONS', path, {
      headers: {
        origin: 'https://app.test',
        'access-control-request-method': method,
        'access-control-request-headers': 'authorization,content-type',
      },
    })
  it('PUT is allowed on /connector-settings/acme, and not on the index', async () => {
    const wk = k.compose({ CORS_ALLOWED_ORIGINS: 'https://app.test' }, { connectors: [acmeMail] } as never)
    const route = await preflight(wk as never, '/connector-settings/acme', 'PUT')
    const index = await preflight(wk as never, '/connector-settings', 'PUT')
    expect(route.headers.get('access-control-allow-methods')?.split(',')).toContain('PUT')
    expect(index.headers.get('access-control-allow-methods')?.split(',') ?? []).not.toContain('PUT')
  })
})

// [[CHN1131]] group 5 ([[CHN211]] D12): the provider settings answer carries the redirect URI to register at the provider, for a provider whose installed connector declares `authorize`.
describe('CHN1131 group 5: the redirect URI line', () => {
  const asked: string[] = []
  const oauthProvider = defineProvider({ id: 'oidc', settings: [{ name: 'client_id', required: true }] })
  const oidcMail = defineConnector({
    id: 'oidc-mail',
    provider: oauthProvider,
    channels: ['email'],
    capabilities: ['capture'],
    authorize: (async (input: { redirect_uri: string }) => {
      asked.push(input.redirect_uri)
      return { url: 'https://login.oidc.test/authorize' }
    }) as never,
    complete: (async () => ({ refused: { code: 'exchange_failed', message: 'no' } })) as never,
  })
  const w = () => k.compose({}, { connectors: [acmeMail, oidcMail], streams: nodeStreams() } as never)

  it('answers the exact callback URI for the provider with authorize, equal to what authorize is given for the same instance, in the view and in the index', async () => {
    const via = w()
    const token = await owner()
    const view = await get(via, token, 'oidc')
    expect(view.status).toBe(200)
    expect(view.body.redirect_uri).toBe(`${INSTANCE.PUBLIC_BASE_URL}/connectors/oidc/oauth/callback`)
    const index = await request(via, 'GET', '/connector-settings', { token })
    expect(index.body.providers.find((p: any) => p.provider === 'oidc').redirect_uri).toBe(view.body.redirect_uri)
    const authorized = await request(via, 'POST', '/meta/v1/connections/authorize', {
      token,
      body: { connector: 'oidc-mail' },
    })
    expect(authorized.status, authorized.text).toBe(200)
    expect(asked).toEqual([view.body.redirect_uri])
  })

  it('a provider whose connectors declare no authorize (acme) has no redirect_uri in its answer or in the index', async () => {
    const via = w()
    const token = await owner()
    expect('redirect_uri' in (await get(via, token, 'acme')).body).toBe(false)
    const index = await request(via, 'GET', '/connector-settings', { token })
    expect(index.body.providers.find((p: any) => p.provider === 'acme')).not.toHaveProperty('redirect_uri')
  })
})
