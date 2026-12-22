import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { providerSettingsHandlers } from './provider-settings-endpoint.js'
import type { ConnectorSettingsRuntime } from './settings-endpoint.js'

// [[CHN1131]] group 5 ([[CHN211]] D12): the redirect URI line's base. With `PUBLIC_BASE_URL` it is that (no trailing slash); without it the request's own origin, as `connections.authorize`'s. The composed Worker's cases are in
// `server-d1`'s `connector-provider-settings.test.ts`; its rig cannot run without a base URL.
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
const appFor = (env: Record<string, string | undefined>) => {
  const runtime: ConnectorSettingsRuntime = {
    port: { read: async () => [], apply: async () => undefined, delete: async () => undefined },
    env,
    invalidate: () => undefined,
  }
  const h = providerSettingsHandlers({
    runtime,
    installed: [oauthMail, plainMail] as never,
    clock: () => new Date(),
    newId: () => 'id',
    randomBytes: (n) => new Uint8Array(n),
  })
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('principal' as never, { actor: { kind: 'user', id: 'u' }, organizationId: 'o', role: 'owner' } as never)
    await next()
  })
  app.get('/connector-settings', h.index as never)
  return app
}
const providers = async (
  env: Record<string, string | undefined>,
  url = 'https://worker.example.test/connector-settings',
) => {
  const res = await appFor(env).request(url)
  expect(res.status).toBe(200)
  return ((await res.json()) as { providers: Array<Record<string, unknown>> }).providers
}

describe('CHN1131 group 5: the redirect URI’s base', () => {
  it('is PUBLIC_BASE_URL without its trailing slash when set', async () => {
    const [oidc] = await providers({ PUBLIC_BASE_URL: 'https://crm.example.test//' })
    expect(oidc!.redirect_uri).toBe('https://crm.example.test/connectors/oidc/oauth/callback')
  })
  it('is the request’s own origin when PUBLIC_BASE_URL is unset or blank, as authorize’s', async () => {
    for (const env of [{}, { PUBLIC_BASE_URL: '  ' }]) {
      const [oidc] = await providers(env, 'https://worker.example.test/connector-settings')
      expect(oidc!.redirect_uri).toBe('https://worker.example.test/connectors/oidc/oauth/callback')
    }
  })
  it('is absent from a provider whose connectors do not declare authorize', async () => {
    const all = await providers({})
    expect(all.map((p) => [p.provider, 'redirect_uri' in p])).toEqual([
      ['oidc', true],
      ['plain', false],
    ])
  })
})
