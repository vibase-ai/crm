import { describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import type { StorageBinding } from '@vibase/storage'
import { createApp } from '../rest/app.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import type { ConnectorSettingsRuntime } from './settings-endpoint.js'

// [[API1146]] D4 (group 3): the transport decides the redirect URI's base. REST hands the request's origin; MCP hands none, so on an instance without PUBLIC_BASE_URL the entry says null rather than guess.
const oidc = defineConnector({
  id: 'oidc-mail',
  provider: defineProvider({ id: 'oidc', settings: [{ name: 'client_id' }] }),
  channels: ['email'],
  capabilities: ['capture'],
  authorize: (() => ({ url: 'https://login.test/a' })) as never,
  complete: (() => ({ refused: { code: 'exchange_failed', message: 'no' } })) as never,
})
const appFor = (vars: Record<string, string | undefined>) => {
  const connectorSettings: ConnectorSettingsRuntime = {
    port: { read: async () => [], apply: async () => undefined, delete: async () => undefined },
    env: vars,
    invalidate: () => undefined,
  }
  return createApp({
    storage: () => ({}) as StorageBinding,
    userAuthenticator: fakeUserAuthenticator(),
    connectors: [oidc] as never,
    connectorSettings,
  })
}
const token = mintTestUserToken({
  userId: '0190b2c4-0000-7000-8000-000000000001',
  organizationId: '0190b2c4-0000-7000-8000-0000000000a1',
  scopes: ['connector_settings:read'],
  kind: 'user',
})
const rest = async (app: ReturnType<typeof appFor>) =>
  (
    (await (
      await app.request('https://worker.example.test/meta/v1/connector-settings/oidc', {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { redirect_uri: string | null }
  ).redirect_uri
const mcp = async (app: ReturnType<typeof appFor>) => {
  const res = await app.request('https://worker.example.test/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'connector_settings_get', arguments: { provider: 'oidc' } },
    }),
  })
  const out = (await res.json()) as any
  expect(out.result?.isError, JSON.stringify(out)).not.toBe(true)
  return (out.result.structuredContent ?? JSON.parse(out.result.content[0].text)).redirect_uri as string | null
}

describe('the redirect URI over REST and MCP', () => {
  it('without PUBLIC_BASE_URL: the request’s origin over REST, null over MCP', async () => {
    const app = appFor({})
    expect(await rest(app)).toBe('https://worker.example.test/connectors/oidc/oauth/callback')
    expect(await mcp(app)).toBeNull()
  })
  it('with PUBLIC_BASE_URL: the same URI over both', async () => {
    const app = appFor({ PUBLIC_BASE_URL: 'https://crm.example.test/' })
    expect(await rest(app)).toBe('https://crm.example.test/connectors/oidc/oauth/callback')
    expect(await mcp(app)).toBe('https://crm.example.test/connectors/oidc/oauth/callback')
  })
})
