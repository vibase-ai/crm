import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { uuidv7 } from '@vibase/storage'
import { clerkUser, mintClerkToken } from '@vibase/api/test/clerk'
import { AUTH_BASE } from './test/auth-kit.js'
import { INSTANCE, SETTINGS_URL } from './test/connector-settings-kit.js'
import { bootstrapD1, clerkKit, composeD1Worker as composeKitWorker, openWorkerD1 } from './test/kit.js'
import { openSettingsKit, request, type SettingsKit } from './test/connector-settings-kit.js'

// [[API1146]] group 2 and 7: who may call `connector_settings.list|get|update|delete` (the matrix of caller x operation, REST and MCP), and that the surfaces carry the operations: OpenAPI, the MCP tool list.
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
  ],
})
const acmeMail = defineConnector({
  id: 'acme-mail',
  provider: acme,
  channels: ['email'],
  capabilities: ['capture'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
})
const worker = () => k.compose({}, { connectors: [acmeMail] } as never)
const BASE = '/meta/v1/connector-settings'

/** The four operations of one provider: a kit provider and Gmail ([[API1147]] D10: the matrix reruns with `gmail`, one case per caller kind and operation). */
const opsOf = (provider: string, body: Record<string, unknown>) =>
  [
    { op: 'list', tool: 'connector_settings_list', write: false, method: 'GET', path: BASE, args: {} },
    {
      op: 'get',
      tool: 'connector_settings_get',
      write: false,
      method: 'GET',
      path: `${BASE}/${provider}`,
      args: { provider },
    },
    {
      op: 'update',
      tool: 'connector_settings_update',
      write: true,
      method: 'PATCH',
      path: `${BASE}/${provider}`,
      args: { provider, ...body },
      body,
    },
    {
      op: 'delete',
      tool: 'connector_settings_delete',
      write: true,
      method: 'DELETE',
      path: `${BASE}/${provider}`,
      args: { provider },
    },
  ] as const
const PROVIDERS = {
  acme: opsOf('acme', { settings: { region: 'eu' }, secrets: { api_key: 'sk-matrix-PLAINTEXT' } }),
  gmail: opsOf('gmail', {
    settings: { client_id: 'matrix.apps.googleusercontent.com' },
    secrets: { client_secret: 'sk-matrix-PLAINTEXT' },
  }),
}
const OPS = PROVIDERS.acme

const agentKey = async (scopes: string[]) => {
  await k.w.d1.prepare('update agents set scopes = ?').bind(JSON.stringify(scopes)).run()
  return k.apiKey
}
const cli = async (cookie: string, scope: string) =>
  (await k.kit.deviceTokens(cookie, 'vibase-cli', scope)).access_token

type Who = { name: string; token: () => Promise<string>; allowed: ReadonlySet<string> }
const READ = new Set(['list', 'get'])
const ALL = new Set(['list', 'get', 'update', 'delete'])
const NONE = new Set<string>()
const who: Who[] = [
  { name: 'the owner’s session', token: async () => (await k.person('owner')).session(), allowed: ALL },
  {
    name: 'the owner’s CLI login (first-party token)',
    token: async () => cli((await k.person('owner')).cookie, 'openid connector_settings:read connector_settings:write'),
    allowed: ALL,
  },
  { name: 'a member’s session', token: async () => (await k.person('member')).session(), allowed: NONE },
  { name: 'an API key agent granted read', token: () => agentKey(['connector_settings:read']), allowed: READ },
  {
    name: 'a delegated MCP connector granted read',
    token: async () => {
      const o = await k.person('owner')
      const client = await k.kit.registerClient('Claude Desktop')
      return (await k.kit.deviceTokens(o.cookie, client, 'openid connector_settings:read')).access_token
    },
    allowed: READ,
  },
]

const MATRIX = who.flatMap((caller) =>
  Object.entries(PROVIDERS).map(([provider, ops]) => ({ name: caller.name, provider, caller, ops })),
)

const mcp = (w: ReturnType<typeof worker>, token: string, name: string, args: Record<string, unknown>) =>
  request(w, 'POST', '/mcp', {
    token,
    headers: { accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
const mcpText = (res: { text: string }) => {
  const data = res.text.split('\n').find((l) => l.startsWith('data:'))
  return JSON.parse(data ? data.slice(5) : res.text)
}

describe.each(MATRIX)('REST: $name, $provider', ({ caller, ops }) => {
  it.each(ops)('$op answers the matrix', async (o) => {
    const w = worker()
    const token = await caller.token()
    const res = await request(w, o.method, o.path, { token, ...('body' in o ? { body: o.body } : {}) })
    if (caller.allowed.has(o.op)) {
      expect(res.status, res.text).toBe(200)
      expect(res.text).not.toContain('sk-matrix-PLAINTEXT')
    } else {
      expect([res.status, res.body?.error?.code], res.text).toEqual([403, 'insufficient_scope'])
      expect(res.body.error.message).toContain(o.write ? 'connector_settings:write' : 'connector_settings:read')
      expect(await k.controlSql('select name from connector_settings')).toEqual([])
    }
  })
})

describe.each(MATRIX)('MCP: $name, $provider', ({ caller, ops }) => {
  it.each(ops)('$tool answers the matrix', async (o) => {
    const w = worker()
    const token = await caller.token()
    const res = await mcp(w, token, o.tool, o.args)
    const out = mcpText(res)
    if (caller.allowed.has(o.op)) {
      expect(res.text).not.toContain('sk-matrix-PLAINTEXT')
      expect(out.result?.isError ?? false, res.text).toBe(false)
    } else {
      expect(out.result?.isError, res.text).toBe(true)
      expect(out.result.structuredContent.error, res.text).toEqual({
        code: 'insufficient_scope',
        message: `requires connector_settings:${o.write ? 'write' : 'read'}`,
      })
      expect(await k.controlSql('select name from connector_settings')).toEqual([])
    }
  })
})

describe('write is never grantable', () => {
  it('agents.create with connector_settings:write is 400 scope_not_grantable; read is accepted', async () => {
    const token = await (await k.person('owner')).session()
    const refused = await request(worker(), 'POST', '/meta/v1/agents', {
      token,
      body: { name: 'writer', scopes: ['connector_settings:write'] },
    })
    expect([refused.status, refused.body?.error?.code], refused.text).toEqual([400, 'scope_not_grantable'])
    const ok = await request(worker(), 'POST', '/meta/v1/agents', {
      token,
      body: { name: 'reader', scopes: ['connector_settings:read'] },
    })
    expect(ok.status, ok.text).toBe(201)
  })
  it('a delegated client cannot even request write: the device grant refuses the scope', async () => {
    const o = await k.person('owner')
    const client = await k.kit.registerClient('Claude Desktop')
    await expect(
      k.kit.deviceTokens(o.cookie, client, 'openid connector_settings:read connector_settings:write'),
    ).rejects.toThrow(/invalid_scope/)
  })
})

describe('the credential and the organisation', () => {
  it.each(OPS)('$op: no bearer is 401 and an invalid one is 401', async (o) => {
    for (const token of [undefined, 'aaaa.bbbb.cccc']) {
      const res = await request(worker(), o.method, o.path, { ...(token ? { token } : {}) })
      expect([res.status, res.body?.error?.code]).toEqual([401, 'unauthenticated'])
    }
  })
  it('an X-Organization-Id naming another organisation is 403 organization_forbidden', async () => {
    const token = await (await k.person('owner')).session()
    const res = await request(worker(), 'GET', BASE, { token, headers: { 'x-organization-id': uuidv7() } })
    expect([res.status, res.body?.error?.code]).toEqual([403, 'organization_forbidden'])
  })
})

describe('the surfaces carry the operations (group 7)', () => {
  it('OpenAPI lists the four operations on /meta/v1 with the tag and their scopes; /api/v1 does not', async () => {
    const meta = await request(worker(), 'GET', '/meta/v1/openapi.json')
    expect(meta.status).toBe(200)
    const paths = meta.body.paths
    expect(Object.keys(paths[BASE] ?? {})).toEqual(['get'])
    const one = paths[`${BASE}/{provider}`]
    expect(Object.keys(one).sort()).toEqual(['delete', 'get', 'patch'])
    for (const m of ['get', 'patch', 'delete']) expect(one[m].tags).toEqual(['connector_settings'])
    expect(JSON.stringify(one.patch)).toContain('connector_settings:write')
    expect(JSON.stringify(one.get)).toContain('connector_settings:read')
    const records = await request(worker(), 'GET', '/api/v1/openapi.json')
    expect(records.text).not.toContain('connector-settings')
  })

  it('the MCP tool list has the four tools for the owner and the two reads for a read-scoped agent', async () => {
    const w = worker()
    const list = async (token: string) => {
      const res = await request(w, 'POST', '/mcp', {
        token,
        headers: { accept: 'application/json, text/event-stream' },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      return (mcpText(res).result.tools as { name: string }[])
        .map((t) => t.name)
        .filter((n) => n.startsWith('connector_settings'))
    }
    expect((await list(await (await k.person('owner')).session())).sort()).toEqual(OPS.map((o) => o.tool).sort())
    expect((await list(await agentKey(['connector_settings:read']))).sort()).toEqual([
      'connector_settings_get',
      'connector_settings_list',
    ])
  })
})

// [[API1147]] D10, moved from the old route's suite ([[CHN737]] D7): Gmail's entry under the alternative provider, and its redirect URI and push endpoint built on the request's origin or PUBLIC_BASE_URL.
describe('Clerk (the alternative provider)', () => {
  it('the workspace authenticator’s owner may read Gmail’s entry; a member and an agent account may not; the two URLs follow PUBLIC_BASE_URL', async () => {
    const w = await openWorkerD1()
    try {
      const ck = await clerkKit()
      await w.d1.prepare('drop table if exists d1_migrations').run()
      await bootstrapD1(w.d1, { organizationName: 'Clerk', agentName: 'seed', authOrgId: ck.issuer.issuer })
      const wk = composeKitWorker({ ...ck.env, DB: w.d1, ...INSTANCE }, { fetch: ck.fetch })
      const answers: unknown[] = []
      for (const role of ['owner', 'member', 'agent']) {
        const sub = `user_${role}`
        ck.profiles.set(sub, clerkUser({ id: sub, email: `${role}@x.test`, role }))
        const token = await mintClerkToken(ck.issuer, { sub, extra: { vibase_role: role } })
        const res = await request(wk, 'GET', SETTINGS_URL, { token })
        answers.push([role, res.status, res.body.error?.code])
      }
      const owner = await mintClerkToken(ck.issuer, { sub: 'user_owner', extra: { vibase_role: 'owner' } })
      const urls = async (base: string | undefined) => {
        const other = composeKitWorker({ ...ck.env, DB: w.d1, ...INSTANCE, PUBLIC_BASE_URL: base }, { fetch: ck.fetch })
        const { body } = await request(other, 'GET', SETTINGS_URL, { token: owner })
        return [body.redirect_uri, body.gmail.push_endpoint]
      }
      expect(await urls(undefined)).toEqual([`${AUTH_BASE}/oauth/callback/google`, `${AUTH_BASE}/inbound/gmail`])
      expect(await urls('https://crm.example/')).toEqual([
        'https://crm.example/oauth/callback/google',
        'https://crm.example/inbound/gmail',
      ])
      expect(answers).toEqual([
        ['owner', 200, undefined],
        ['member', 403, 'insufficient_scope'],
        ['agent', 403, 'insufficient_scope'],
      ])
    } finally {
      await w.dispose()
    }
  }, 30_000)
})
