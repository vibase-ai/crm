import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { nodeStreams } from '@vibase/api/test/streams'
import { connectorHostPortsFor } from './compose.js'
import { INSTANCE, SETTINGS_URL, openSettingsKit, request, type SettingsKit } from './test/connector-settings-kit.js'

// [[API1146]] (moved from [[CHN1125]]'s route suite): an installed kit provider's settings as the four `connector_settings.*` control operations on `/meta/v1`, on the composed Worker with real Better Auth tokens and a
// real control D1. Groups 3 to 6 and 7's route-gone half of the charter.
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

const BASE = '/meta/v1/connector-settings'
const KEY = { api_key: 'sk-live-PLAINTEXT-123' }
const GOOD = { settings: { region: 'eu', label: 'main' }, secrets: { ...KEY, signing_secret: 'whsec-PLAINTEXT-456' } }
const SECRETS = [GOOD.secrets.api_key, GOOD.secrets.signing_secret]

const stored = () =>
  k.controlSql('select connector, name, value, secret, key_version from connector_settings order by name')
const audits = () =>
  k.controlSql(
    "select actor_id, action, target_type, target_id, detail from control_audit where action like 'connector_settings.%' order by rowid",
  )
const crmEvents = async () => (await k.sql('select count(*) as n from events'))[0].n as number
const patch = (w: ReturnType<typeof worker>, token: string, body: unknown, provider = 'acme') =>
  request(w, 'PATCH', `${BASE}/${provider}`, { token, body })
const get = (w: ReturnType<typeof worker>, token: string, provider = 'acme') =>
  request(w, 'GET', `${BASE}/${provider}`, { token })
const entry = (view: any, name: string) => view.settings.find((s: any) => s.name === name)

describe('group 3: the entry and the list (D4)', () => {
  it('update stores (the secret sealed, the plain value plain); get answers the entry with a secret as set and no value; the host reads them unsealed', async () => {
    const w = worker()
    const token = await owner()
    const res = await patch(w, token, GOOD)
    expect([res.status, res.text]).toEqual([200, expect.any(String)])
    expect(res.body.provider).toBe('acme')
    expect(res.body.connectors).toEqual(['acme-dms', 'acme-mail'])
    expect(res.body.source).toBe('database')
    expect(res.body.redirect_uri).toBeNull()
    expect(res.body.updated_by).toEqual(expect.any(String))
    expect(new Date(res.body.updated_at).toString()).not.toBe('Invalid Date')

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
  })

  it('the list is { data } sorted by provider id, each entry holding connectors (sorted), definitions in declared order and the set state', async () => {
    const zed = connector(
      'zed-mail',
      defineProvider({ id: 'zed', settings: [{ name: 'token', secret: true, required: true }] }),
    )
    const w = worker([zed, acmeMail, acmeDms, quietMail])
    const token = await owner()
    await patch(w, token, { settings: { region: 'eu' }, secrets: KEY })
    const res = await request(w, 'GET', BASE, { token })
    expect(res.status).toBe(200)
    expect(Object.keys(res.body)).toEqual(['data'])
    expect(res.body.data.map((p: any) => p.provider)).toEqual(['gmail', 'acme', 'zed'])
    const [, p, z] = res.body.data
    expect(p.connectors).toEqual(['acme-dms', 'acme-mail'])
    expect(p.source).toBe('database')
    expect(p.settings).toEqual([
      { name: 'api_key', secret: true, required: true, set: true, value: null },
      { name: 'region', secret: false, required: true, set: true, value: 'eu' },
      { name: 'label', secret: false, required: false, set: false, value: null },
      { name: 'signing_secret', secret: true, required: false, set: false, value: null },
    ])
    expect(p.configured).toBe(true)
    expect(z.configured).toBe(false)
    expect([z.updated_at, z.updated_by]).toEqual([null, null])
    expect(res.text).not.toContain(KEY.api_key)
  })

  it('a provider with no settings is absent; nothing installed with settings leaves Gmail’s entry alone in the list', async () => {
    const token = await owner()
    for (const connectors of [[quietMail], []] as const) {
      const res = await request(worker([...connectors]), 'GET', BASE, { token })
      expect([res.status, res.body.data.map((e: any) => e.provider)]).toEqual([200, ['gmail']])
    }
  })

  it.each([
    ['GET', 'not installed', 'nope'],
    ['PATCH', 'not installed', 'nope'],
    ['DELETE', 'not installed', 'nope'],
    ['GET', 'installed with no settings', 'quiet'],
    ['PATCH', 'installed with no settings', 'quiet'],
    ['DELETE', 'installed with no settings', 'quiet'],
  ])('%s of %s is 404 not_found and writes nothing', async (method, _why, provider) => {
    const token = await owner()
    const res = await request(worker(), method, `${BASE}/${provider}`, {
      token,
      ...(method === 'PATCH' ? { body: GOOD } : {}),
    })
    expect([res.status, res.body.error.code]).toEqual([404, 'not_found'])
    expect([await stored(), await audits()]).toEqual([[], []])
  })
})

describe('group 5: update is a patch (D6)', () => {
  it('omitted settings are unchanged: a plain value and a secret both survive a body that names neither', async () => {
    const w = worker()
    const token = await owner()
    await patch(w, token, GOOD)
    const res = await patch(w, token, { settings: { region: 'us' } })
    expect(res.status, res.text).toBe(200)
    const rows = await stored()
    expect(rows.map((r: any) => r.name)).toEqual(['api_key', 'label', 'region', 'signing_secret'])
    expect(rows.find((r: any) => r.name === 'region').value).toBe('us')
    expect(rows.find((r: any) => r.name === 'label').value).toBe('main')
    const audited = (await audits()).length
    const bare = await patch(w, token, {})
    expect(bare.status, bare.text).toBe(200)
    expect((await stored()).length).toBe(4)
    // A patch that changes nothing writes nothing: no batch, no audit row.
    expect((await audits()).length).toBe(audited)
    expect((await patch(w, token, { settings: { label: null } })).status).toBe(200)
    const cleared = (await audits()).length
    expect((await patch(w, token, { settings: { label: null } })).status).toBe(200)
    expect((await audits()).length).toBe(cleared)
  })

  it('a plain setting sent null or blank is cleared; a blank secret is unchanged; values are stored trimmed', async () => {
    const w = worker()
    const token = await owner()
    await patch(w, token, GOOD)
    const before = (await stored()).find((r: any) => r.name === 'api_key').value
    expect((await patch(w, token, { settings: { label: null } })).status).toBe(200)
    expect((await stored()).map((r: any) => r.name)).toEqual(['api_key', 'region', 'signing_secret'])
    await patch(w, token, { settings: { label: 'x' } })
    expect((await patch(w, token, { settings: { label: '   ' }, secrets: { api_key: '  ' } })).status).toBe(200)
    const rows = await stored()
    expect(rows.map((r: any) => r.name)).toEqual(['api_key', 'region', 'signing_secret'])
    expect(rows.find((r: any) => r.name === 'api_key').value).toBe(before)
    await patch(w, token, { settings: { region: '  eu-2  ' } })
    expect((await stored()).find((r: any) => r.name === 'region').value).toBe('eu-2')
  })

  it('a required setting that is cleared, or neither sent nor stored, is 400 naming it', async () => {
    const w = worker()
    const token = await owner()
    await patch(w, token, GOOD)
    const cleared = await patch(w, token, { settings: { region: null } })
    expect([cleared.status, cleared.body.error.code]).toEqual([400, 'validation_error'])
    expect(cleared.body.error.details.map((d: any) => d.setting)).toEqual(['region'])
    expect((await stored()).find((r: any) => r.name === 'region').value).toBe('eu')
  })

  const refused = async (body: unknown, status: number, code: string, raw?: string, contentType?: string) => {
    const w = worker()
    const token = await owner()
    const res = await request(w, 'PATCH', `${BASE}/acme`, {
      token,
      ...(raw === undefined ? { body } : { raw }),
      ...(contentType ? { headers: { 'content-type': contentType } } : {}),
    })
    expect([res.status, res.body?.error?.code], res.text).toEqual([status, code])
    expect([await stored(), await audits()]).toEqual([[], []])
    return res
  }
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
    [
      'an extra top-level key (confirm_reconnect is Gmail’s)',
      { settings: { region: 'eu' }, secrets: KEY, confirm_reconnect: true },
      undefined,
    ],
  ])('a body that is %s is 400 validation_error', async (_n, body, raw) => {
    await refused(body, 400, 'validation_error', raw)
  })
  it('writing a secret with no CREDENTIALS_KEY is 409 instance_keys_missing with the missing names, and writes nothing', async () => {
    const w = k.compose({ CREDENTIALS_KEY: undefined }, { connectors: [acmeMail] } as never)
    const res = await request(w, 'PATCH', `${BASE}/acme`, { token: await owner(), body: GOOD })
    expect([res.status, res.body.error.code]).toEqual([409, 'instance_keys_missing'])
    expect(res.body.error.missing).toEqual(expect.arrayContaining(['CREDENTIALS_KEY']))
    expect([await stored(), await audits()]).toEqual([[], []])
  })
})

describe('group 6: delete, audit and invariant 5 (D7, D8)', () => {
  it('delete removes every stored setting and answers the entry unset', async () => {
    const w = worker()
    const token = await owner()
    await patch(w, token, GOOD)
    const del = await request(w, 'DELETE', `${BASE}/acme`, { token })
    expect(del.status).toBe(200)
    expect(await stored()).toEqual([])
    const ports = connectorHostPortsFor({ CONTROL_DB: k.w.control, CREDENTIALS_KEY: INSTANCE.CREDENTIALS_KEY } as never)
    expect(await ports.settings('acme')).toEqual({})
    expect(entry(del.body, 'api_key').set).toBe(false)
    expect(del.body.configured).toBe(false)
    expect(del.body.source).toBe('database')
  })

  it('a delete with nothing stored writes no audit row and answers the same entry', async () => {
    const w = worker()
    const del = await request(w, 'DELETE', `${BASE}/acme`, { token: await owner() })
    expect(del.status).toBe(200)
    expect(del.body.configured).toBe(false)
    expect(await audits()).toEqual([])
  })

  it('each write is one control batch with its audit row naming setting names and never a value; no CRM event; a read writes nothing', async () => {
    const w = worker()
    const token = await owner()
    const events = await crmEvents()
    const batches: number[] = []
    const control = k.w.control
    const realBatch = control.batch.bind(control)
    control.batch = ((b: unknown[]) => (batches.push(b.length), realBatch(b as never))) as never
    try {
      await patch(w, token, GOOD)
      await request(w, 'DELETE', `${BASE}/acme`, { token })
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
    expect(await crmEvents()).toBe(events)
    await patch(w, token, GOOD)
    const auditsBefore = (await audits()).length
    const rowsBefore = await stored()
    k.settingsStatements.length = 0
    await get(w, token)
    await request(w, 'GET', BASE, { token })
    expect([(await audits()).length, await stored()]).toEqual([auditsBefore, rowsBefore])
    expect(k.settingsStatements.every((q) => /^\s*select/i.test(q))).toBe(true)
  })
})

describe('group 4: no secret leaves the store (D5)', () => {
  it('no answer, refusal, log line or audit row holds a secret’s plaintext or its sealed text', async () => {
    const logs: string[] = []
    for (const m of ['log', 'info', 'warn', 'error'] as const)
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')))
    const w = worker()
    const token = await owner()
    const answers = [
      await patch(w, token, GOOD),
      await patch(w, token, { settings: { region: 'eu', label: 'forbidden' }, secrets: { api_key: 'sk-REFUSED-999' } }),
      await patch(w, token, { settings: { bogus: 1 }, secrets: { api_key: 'sk-REFUSED-999' } }),
      await patch(w, token, { settings: { bogus: 'x' }, secrets: { api_key: 'sk-REFUSED-999' } }),
      await get(w, token),
      await request(w, 'GET', BASE, { token }),
      await request(w, 'GET', `${BASE}/nope`, { token }),
      await request(w, 'DELETE', `${BASE}/acme`, { token }),
    ]
    await patch(w, token, GOOD)
    const sealed = (await stored()).filter((r: any) => r.secret === 1).map((r: any) => r.value as string)
    expect(sealed.length).toBe(2)
    answers.push(await get(w, token), await request(w, 'GET', BASE, { token }))
    const everything = JSON.stringify([answers.map((a) => a.text), logs, await audits()])
    for (const s of [...SECRETS, 'sk-REFUSED-999', ...sealed]) expect(everything).not.toContain(s)
  })

  it('a sealed row stored under a plain name is shown as value null', async () => {
    const w = worker()
    const token = await owner()
    await patch(w, token, GOOD)
    await k.w.control
      .prepare("update connector_settings set secret = 1, key_version = 1 where connector = 'acme' and name = 'region'")
      .run()
    const view = await get(w, token)
    expect(entry(view.body, 'region')).toMatchObject({ secret: false, set: true, value: null })
  })
})

describe('group 7: the root routes are gone, Gmail’s too', () => {
  it.each([
    ['GET', '/connector-settings'],
    ['GET', '/connector-settings/acme'],
    ['PUT', '/connector-settings/acme'],
    ['DELETE', '/connector-settings/acme'],
    ['GET', '/connector-settings/gmail'],
    ['PUT', '/connector-settings/gmail'],
    ['DELETE', '/connector-settings/gmail'],
  ])('%s %s at the root is no route, for the owner', async (method, path) => {
    const res = await request(worker(), method, path, {
      token: await owner(),
      ...(method === 'PUT' ? { body: GOOD } : {}),
    })
    expect([res.status, res.body?.error?.code]).toEqual([404, 'not_found'])
    expect([await stored(), await audits()]).toEqual([[], []])
  })

  it('with a kit provider declaring the id gmail installed, the operations’ gmail is still Gmail’s (its entry, its refusals)', async () => {
    const w = k.compose({}, { connectors: [acmeMail, connector('gmail-like', gmailLike)] } as never)
    const token = await owner()
    const res = await request(w, 'GET', SETTINGS_URL, { token })
    expect(res.status).toBe(200)
    expect([res.body.provider, res.body.connectors]).toEqual(['gmail', ['gmail']])
    expect(res.body.gmail).toBeDefined()
    const bad = await request(w, 'PATCH', SETTINGS_URL, { token, body: { secrets: { k: 'x' } } })
    expect([bad.status, bad.body.error.code]).toEqual([400, 'validation_error'])
  })

  it('confirm_reconnect is Gmail’s: a kit provider’s update and delete refuse it (API1147 D10)', async () => {
    const w = worker()
    const token = await owner()
    const update = await request(w, 'PATCH', `${BASE}/acme`, { token, body: { ...GOOD, confirm_reconnect: true } })
    expect([update.status, update.body.error.code]).toEqual([400, 'validation_error'])
    const remove = await request(w, 'DELETE', `${BASE}/acme?confirm_reconnect=true`, { token })
    expect([remove.status, remove.body.error.code]).toEqual([400, 'validation_error'])
    expect([await stored(), await audits()]).toEqual([[], []])
  })

  it('a kit provider declaring the id gmail is not listed beside Gmail’s entry and writes nothing under gmail', async () => {
    const w = k.compose({}, { connectors: [acmeMail, connector('gmail-like', gmailLike)] } as never)
    const token = await owner()
    const idx = await request(w, 'GET', BASE, { token })
    expect(idx.body.data.map((p: any) => p.provider)).toEqual(['gmail', 'acme'])
    const via = await request(w, 'PATCH', `${BASE}/gmail`, { token, body: { secrets: { k: 'x' } } })
    expect([via.status, via.body.error.code]).toEqual([400, 'validation_error'])
    expect(await stored()).toEqual([])
  })
})

// [[CHN1131]] group 5 ([[CHN211]] D12), D4: the entry carries the redirect URI to register at the provider for a provider whose installed connector declares `authorize`, and null otherwise.
describe('the redirect URI (D4)', () => {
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

  it('is the exact callback URI for the provider with authorize, equal to what authorize is given, in the entry and in the list', async () => {
    const via = w()
    const token = await owner()
    const view = await get(via, token, 'oidc')
    expect(view.status).toBe(200)
    expect(view.body.redirect_uri).toBe(`${INSTANCE.PUBLIC_BASE_URL}/connectors/oidc/oauth/callback`)
    const index = await request(via, 'GET', BASE, { token })
    expect(index.body.data.find((p: any) => p.provider === 'oidc').redirect_uri).toBe(view.body.redirect_uri)
    const authorized = await request(via, 'POST', '/meta/v1/connections/authorize', {
      token,
      body: { connector: 'oidc-mail' },
    })
    expect(authorized.status, authorized.text).toBe(200)
    expect(asked).toEqual([view.body.redirect_uri])
  })

  it('is null, present, for a provider whose connectors declare no authorize', async () => {
    const via = w()
    const token = await owner()
    const view = (await get(via, token, 'acme')).body
    expect(Object.hasOwn(view, 'redirect_uri')).toBe(true)
    expect(view.redirect_uri).toBeNull()
    const index = await request(via, 'GET', BASE, { token })
    expect(index.body.data.find((p: any) => p.provider === 'acme').redirect_uri).toBeNull()
  })
})
