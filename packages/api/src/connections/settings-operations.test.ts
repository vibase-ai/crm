import { describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import type { ControlEnv } from '../registry.js'
import { connectorSettingsOperations } from './settings-operations.js'
import type { ConnectorSettingsRuntime } from './settings-endpoint.js'

// [[CHN1131]] group 5 ([[CHN211]] D12), [[API1146]] D4, D1: the redirect URI's base on the operation itself, and the 501 of a composition with no control store. The composed Worker's cases are in `server-d1`'s
// `connector-provider-settings.test.ts`.
const oauthMail = defineConnector({
  id: 'oidc-mail',
  provider: defineProvider({ id: 'oidc', settings: [{ name: 'client_id' }] }),
  channels: ['email'],
  capabilities: ['capture'],
  authorize: (() => ({ url: 'https://login.test/a' })) as never,
  complete: (() => ({ refused: { code: 'exchange_failed', message: 'no' } })) as never,
})
const plainMail = defineConnector({
  id: 'plain-mail',
  provider: defineProvider({ id: 'plain', settings: [{ name: 'key' }] }),
  channels: ['email'],
  capabilities: ['capture'],
  connect: (() => undefined) as never,
})
const env = {
  actor: { kind: 'user', id: 'u' },
  organizationId: 'o',
  now: new Date(),
  newId: () => 'id',
  randomBytes: (n: number) => new Uint8Array(n),
  read: async () => 0,
} as unknown as ControlEnv
const opsFor = (runtime: ConnectorSettingsRuntime | null) =>
  new Map(
    connectorSettingsOperations(runtime, [oauthMail, plainMail] as never, { syncBound: false }).map((o) => [o.name, o]),
  )
const runtimeFor = (vars: Record<string, string | undefined>): ConnectorSettingsRuntime => ({
  port: { read: async () => [], apply: async () => undefined, delete: async () => undefined },
  env: vars,
  invalidate: () => undefined,
})
/** The kit providers' entries: Gmail's, first in the list ([[API1147]] D10), is asserted by its own cases. */
const list = async (vars: Record<string, string | undefined>, origin?: string) =>
  (
    (await opsFor(runtimeFor(vars))
      .get('connector_settings.list')!
      .run(env, { params: {}, query: {}, body: undefined, ...(origin ? { origin } : {}) })) as {
      data: Array<Record<string, unknown>>
    }
  ).data.filter((e) => e.provider !== 'gmail')

describe('the four operations are control operations on the meta surface (D1, D2)', () => {
  it('names, methods, paths, scopes and tag', () => {
    expect(
      [...opsFor(null).values()].map((o) => [
        o.kind,
        o.surface,
        o.name,
        o.method,
        o.path,
        o.tags,
        (o as { scope: unknown }).scope,
      ]),
    ).toEqual([
      [
        'control',
        'meta',
        'connector_settings.list',
        'get',
        '/connector-settings',
        ['connector_settings'],
        { resource: 'connector_settings', action: 'read' },
      ],
      [
        'control',
        'meta',
        'connector_settings.get',
        'get',
        '/connector-settings/{provider}',
        ['connector_settings'],
        { resource: 'connector_settings', action: 'read' },
      ],
      [
        'control',
        'meta',
        'connector_settings.update',
        'patch',
        '/connector-settings/{provider}',
        ['connector_settings'],
        { resource: 'connector_settings', action: 'write' },
      ],
      [
        'control',
        'meta',
        'connector_settings.delete',
        'delete',
        '/connector-settings/{provider}',
        ['connector_settings'],
        { resource: 'connector_settings', action: 'write' },
      ],
    ])
  })
  it.each(['list', 'get', 'update', 'delete'])(
    '%s answers 501 provider_not_configured with no control store',
    async (name) => {
      const op = opsFor(null).get(`connector_settings.${name}`)!
      await expect(
        op.run(env, { params: { provider: 'oidc' }, query: {}, body: { settings: {} } }),
      ).rejects.toMatchObject({ status: 501, code: 'provider_not_configured' })
    },
  )
})

describe('CHN1131 group 5: the redirect URI’s base', () => {
  it('is PUBLIC_BASE_URL without its trailing slash when set', async () => {
    const [oidc] = await list({ PUBLIC_BASE_URL: 'https://crm.example.test//' })
    expect(oidc!.redirect_uri).toBe('https://crm.example.test/connectors/oidc/oauth/callback')
  })
  it('is the request’s own origin when PUBLIC_BASE_URL is unset or blank, as authorize’s', async () => {
    for (const vars of [{}, { PUBLIC_BASE_URL: '  ' }]) {
      const [oidc] = await list(vars, 'https://worker.example.test')
      expect(oidc!.redirect_uri).toBe('https://worker.example.test/connectors/oidc/oauth/callback')
    }
  })
  it('is null with neither a base nor an origin (MCP on an instance without PUBLIC_BASE_URL)', async () => {
    const [oidc] = await list({})
    expect(oidc!.redirect_uri).toBeNull()
  })
  it('is null, present, for a provider whose connectors do not declare authorize', async () => {
    const all = await list({ PUBLIC_BASE_URL: 'https://crm.example.test' })
    expect(all.map((p) => [p.provider, p.redirect_uri])).toEqual([
      ['oidc', 'https://crm.example.test/connectors/oidc/oauth/callback'],
      ['plain', null],
    ])
  })
})
