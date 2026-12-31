import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { createVibaseRegistry } from '../operations.js'
import type { ContractSession, ContractTenant } from '../test/contract.js'
import { d1Backend } from '../test/d1-backend.js'
import { schemaDocument } from './document.js'

// [[CHN1069]] D20 (1066.30, 1069.2): `schema.get` lists the installed connectors; the tool lists do not change with them.
const sandbox = defineProvider({ id: 'sandbox' })
const dms = defineProvider({ id: 'zernio' })
const connectors = [
  defineConnector({
    id: 'sandbox',
    provider: sandbox,
    channels: ['email', 'calendar'],
    capabilities: ['capture', 'send'],
    connect: (async () => ({})) as never,
    inject: (async () => ({})) as never,
    injectCalendarEvent: (async () => ({})) as never,
  }),
  defineConnector({
    id: 'mail-only',
    provider: defineProvider({ id: 'mailonly' }),
    channels: ['email'],
    capabilities: ['capture'],
    connect: (async () => ({})) as never,
    inject: (async () => ({})) as never,
  }),
  defineConnector({
    id: 'zernio-mail',
    provider: dms,
    channels: ['email'],
    capabilities: ['send', 'delivery_events'],
    connect: (async () => ({})) as never,
  }),
  // [[CHN211]] D3: a connector that connects through the browser says so.
  defineConnector({
    id: 'outlook-like',
    provider: defineProvider({ id: 'outlooklike' }),
    channels: ['email'],
    capabilities: ['capture', 'send'],
    authorize: (async () => ({})) as never,
    complete: (async () => ({})) as never,
    // [[CHN1178]] D7: declaring `sync` is what `syncable` says; the others above declare none.
    sync: (async () => undefined) as never,
  } as never),
]

describe('schema.get lists the installed connectors', () => {
  let s: ContractSession
  let t: ContractTenant
  beforeAll(async () => {
    s = await d1Backend().open(createVibaseRegistry({ connectors }))
  })
  afterAll(async () => {
    await s.close()
  })
  beforeEach(async () => {
    t = (await s.reset()).a
  })

  it('answers { id, provider, channels, capabilities, injects } for each: email for inject, calendar for injectCalendarEvent, [] for none, and no injectable key', async () => {
    const res = await s.call(t, 'agent', ['schema:read'], 'GET', '/meta/v1/schema')
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(schemaDocument.parse(body).connectors).toEqual([
      {
        id: 'sandbox',
        provider: 'sandbox',
        channels: ['email', 'calendar'],
        capabilities: ['capture', 'send'],
        address_kind: 'email',
        connect: 'direct',
        syncable: false,
        injects: ['email', 'calendar'],
      },
      {
        id: 'mail-only',
        provider: 'mailonly',
        channels: ['email'],
        capabilities: ['capture'],
        address_kind: 'email',
        connect: 'direct',
        syncable: false,
        injects: ['email'],
      },
      {
        id: 'zernio-mail',
        provider: 'zernio',
        channels: ['email'],
        capabilities: ['send', 'delivery_events'],
        address_kind: 'email',
        connect: 'direct',
        syncable: false,
        injects: [],
      },
      {
        id: 'outlook-like',
        provider: 'outlooklike',
        channels: ['email'],
        capabilities: ['capture', 'send'],
        address_kind: 'email',
        connect: 'oauth',
        syncable: true,
        injects: [],
      },
    ])
    expect(JSON.stringify(body)).not.toContain('injectable')
  })
})

// [[API1093]] group 7 (D33): `schema.get` lists the integrations each connector contributes to inbound endpoints, so an agent knows the names `inbound_endpoints.create` takes.
describe('schema.get lists each connector’s integrations (API1093 D33)', () => {
  const presets = [
    defineConnector({
      id: 'forms',
      provider: defineProvider({ id: 'forms' }),
      inbound: {
        'forms-cb': { verify: async () => true, unsigned: true, normalize: () => ({ answers: [] }) },
        'forms-hmac': {
          verify: { scheme: 'hmac', signature_header: 'X-Sig', signature_encoding: 'hex' },
          event_id: { header: 'X-Id' },
        },
        'forms-std': { verify: { scheme: 'standard_webhooks' } },
        'forms-ts': { verify: { scheme: 'hmac_timestamped', signature_header: 'Sig' }, unsigned: true },
      },
    }),
    defineConnector({
      id: 'mail-with-presets',
      provider: defineProvider({ id: 'mail' }),
      channels: ['email'],
      capabilities: ['capture'],
      connect: (async () => ({})) as never,
      inbound: { 'mail-hook': { verify: async () => true } },
    }),
    connectors[0]!,
  ]
  let s: ContractSession
  let t: ContractTenant
  beforeAll(async () => {
    s = await d1Backend().open(createVibaseRegistry({ connectors: presets }))
  })
  afterAll(async () => {
    await s.close()
  })
  beforeEach(async () => {
    t = (await s.reset()).a
  })

  it('answers each integration as { name, verify, unsigned, normalizes }, a preset-only connector with empty channels and capabilities, and no integrations key for a connector with none', async () => {
    const res = await s.call(t, 'agent', ['schema:read'], 'GET', '/meta/v1/schema')
    expect(res.status).toBe(200)
    const body = schemaDocument.parse(await res.json())
    expect(body.connectors).toEqual([
      {
        id: 'forms',
        provider: 'forms',
        channels: [],
        capabilities: [],
        address_kind: 'email',
        connect: 'direct',
        syncable: false,
        injects: [],
        integrations: [
          { name: 'forms-cb', verify: 'callback', unsigned: true, normalizes: true },
          { name: 'forms-hmac', verify: 'hmac', unsigned: false, normalizes: false },
          { name: 'forms-std', verify: 'standard_webhooks', unsigned: false, normalizes: false },
          { name: 'forms-ts', verify: 'hmac_timestamped', unsigned: true, normalizes: false },
        ],
      },
      {
        id: 'mail-with-presets',
        provider: 'mail',
        channels: ['email'],
        capabilities: ['capture'],
        address_kind: 'email',
        connect: 'direct',
        syncable: false,
        injects: [],
        integrations: [{ name: 'mail-hook', verify: 'callback', unsigned: false, normalizes: false }],
      },
      {
        id: 'sandbox',
        provider: 'sandbox',
        channels: ['email', 'calendar'],
        capabilities: ['capture', 'send'],
        address_kind: 'email',
        connect: 'direct',
        syncable: false,
        injects: ['email', 'calendar'],
      },
    ])
    expect(Object.keys(body.connectors[2]!)).not.toContain('integrations')
  })
})

describe('the tool list does not change with the installed list', () => {
  it('registers the same operations with and without connectors', () => {
    const names = (r: ReturnType<typeof createVibaseRegistry>) => r.operations().map((o) => o.name)
    expect(names(createVibaseRegistry({ connectors }))).toEqual(names(createVibaseRegistry()))
    expect(names(createVibaseRegistry())).toContain('connections.create')
  })

  it('declares the same scopes with and without connectors', () => {
    expect(createVibaseRegistry({ connectors }).declaredScopes()).toEqual(createVibaseRegistry().declaredScopes())
  })
})

describe('with nothing installed', () => {
  let s: ContractSession
  let t: ContractTenant
  beforeAll(async () => {
    s = await d1Backend().open(createVibaseRegistry())
  })
  afterAll(async () => {
    await s.close()
  })
  beforeEach(async () => {
    t = (await s.reset()).a
  })
  it('connectors is an empty list, present', async () => {
    const res = await s.call(t, 'agent', ['schema:read'], 'GET', '/meta/v1/schema')
    expect(((await res.json()) as any).connectors).toEqual([])
  })
})
