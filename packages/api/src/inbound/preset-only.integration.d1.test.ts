import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider, routeEvent } from '@vibase/connector'
import sandbox from '@vibase/connector-sandbox'
import type { InstalledConnector } from '../connections/installed.js'
import { handleConnectorIngress } from '../connectors/ingress.js'
import { connectorTransport } from '../connectors/transport.js'
import type { Actor } from '../test/action-kit.js'
import { openConnectorKit, type ConnectorKit } from '../test/connector-kit.js'
import { presetConnector } from '../test/preset-connectors.js'

// [[API1093]] group 3 (D33, 1093.7's sweep): a connector with `inbound` and no `connect`, `channels` or `capabilities` installed beside the sandbox. Each consumer of the installed list runs as before, and `connections.create` refuses it.
// The consumers, from `git grep -l "InstalledConnector\b" packages` (16 files) and each one's use of the optional fields, are listed in decision 1093.16.
const { connector: presetOnly } = presetConnector('acme-forms')
const shifty = defineConnector({
  id: 'shifty',
  provider: defineProvider({ id: 'shifty' }),
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
  send: (async () => ({ kind: 'sent', result: {} })) as never,
  inject: (async () => undefined) as never,
  disconnected: (async () => {
    throw new Error('a connector that is now preset-only is not told')
  }) as never,
})
/** The connector 'shifty' as a later version of it, which only contributes presets: its connections still exist (they are rows), and every consumer meets a connector with none of the three fields. */
const shiftyAsPresetOnly = { ...presetConnector('shifty').connector, id: 'shifty' } as InstalledConnector

let k: ConnectorKit
let agent: Actor
const connectors: InstalledConnector[] = [shifty as never, sandbox as never, presetOnly]
beforeAll(async () => {
  k = await openConnectorKit({ connectors })
})
afterAll(() => k.close())
beforeEach(async () => {
  connectors[0] = shifty as never
  await k.reset()
  await k.d1.prepare("delete from connection_providers where provider <> 'google'").run()
  agent = await k.actor('worker', 'agent', ['messages:write', 'messages:read', 'connections:write', 'connections:read'])
})
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]

describe('connections.create', () => {
  it('naming a connector without connect is 400 connector_not_connectable and writes no row, identity or event', async () => {
    const before = {
      c: (await k.rows('connections')).length,
      i: (await k.rows('identities')).length,
      e: (await k.rows('events')).length,
    }
    const out = await k.call(k.owner, 'POST', '/meta/v1/connections', {
      connector: 'acme-forms',
      address: 'a@example.test',
    })
    expect(refusal(out)).toEqual([400, 'connector_not_connectable'])
    expect(out.body.error.message).toContain('acme-forms')
    expect({
      c: (await k.rows('connections')).length,
      i: (await k.rows('identities')).length,
      e: (await k.rows('events')).length,
    }).toEqual(before)
  })

  it('a connector with a connection still connects beside it, and an unknown one is still 404', async () => {
    expect(await k.connect(sandbox as never, 'own@sandbox.test')).toMatch(/[0-9a-f-]{36}/)
    const out = await k.call(k.owner, 'POST', '/meta/v1/connections', { connector: 'nope', address: 'a@example.test' })
    expect(refusal(out)).toEqual([404, 'connector_not_installed'])
  })
})

describe('schema.get', () => {
  it('lists it with no channels and no capabilities, and the others as before', async () => {
    const res = await k.call(k.owner, 'GET', '/meta/v1/schema')
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const list = res.body.connectors as Array<Record<string, unknown>>
    expect(list.map((c) => c.id)).toEqual(['shifty', 'sandbox', 'acme-forms'])
    expect(list[2]).toMatchObject({
      id: 'acme-forms',
      provider: 'acme-forms',
      channels: [],
      capabilities: [],
      injects: [],
    })
    expect(list[1]).toMatchObject({ id: 'sandbox', channels: ['email', 'calendar'], injects: ['email', 'calendar'] })
  })
})

describe('a connection whose connector is now preset-only', () => {
  const OWN = 'own@shifty.test'
  const connectLegacy = async () => {
    const id = await k.connect(shifty as never, OWN)
    connectors[0] = shiftyAsPresetOnly
    return id
  }

  it('messages.send answers 409 connection_cannot_send, as for a connector that is not installed', async () => {
    const id = await connectLegacy()
    const out = await k.call(agent, 'POST', '/api/v1/messages/send', {
      connection_id: id,
      mode: 'new',
      subject: 'Hi',
      to: ['x@example.test'],
      body: 'b',
      idempotency_key: 'k1',
    })
    expect(refusal(out)).toEqual([409, 'connection_cannot_send'])
  })

  it('messages.inject answers 409 inject_unsupported', async () => {
    const id = await connectLegacy()
    const out = await k.call(agent, 'POST', '/api/v1/messages/inject', {
      connection_id: id,
      from: { address: 'sender@example.test' },
      to: [OWN],
      subject: 'Hi',
      text: 'there',
    })
    expect(refusal(out)).toEqual([409, 'inject_unsupported'])
  })

  it('connections.delete succeeds and no disconnected hook is looked for', async () => {
    const id = await connectLegacy()
    const lines: string[] = []
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
    try {
      const out = await k.call(k.owner, 'DELETE', `/meta/v1/connections/${id}`)
      expect(out.status, JSON.stringify(out.body)).toBeLessThan(300)
    } finally {
      spy.mockRestore()
    }
    // the connector is told after the commit and a failure is only logged: no such line means nothing tried to call a hook it lacks
    expect(lines.filter((l) => l.includes('disconnected failed'))).toEqual([])
  })

  it('the connector transport answers a send for it not_sent provider_rejected', async () => {
    await connectLegacy()
    const transport = connectorTransport({
      binding: k.binding,
      organizationId: k.organizationId,
      connectors,
      hostFor: k.hostFor,
      objects: k.objects,
    })
    const out = await transport.dispatch({
      resolution: { connector: 'shifty', connection_id: 'x', mailbox: OWN },
      arguments: {},
      clientRef: 'r',
      signal: new AbortController().signal,
    } as never)
    expect(out).toEqual({ kind: 'not_sent', code: 'provider_rejected' })
  })
})

describe('the provider webhook route', () => {
  it('routes an event to the connector that claims it and skips the one that only contributes presets', async () => {
    const handled: string[] = []
    const provider = { id: 'acme-forms', ingress: async () => ({ events: [{ type: 'x' }] }) }
    const claimant = {
      id: 'claimant',
      provider,
      channels: ['email'],
      capabilities: ['capture'],
      connect: async () => ({}),
      receives: {},
      handle: async () => {
        handled.push('claimant')
      },
    } as unknown as InstalledConnector
    // the connectors of one provider share its declaration, so the preset-only one carries the same ingress
    const list = [{ ...presetOnly, provider } as InstalledConnector, claimant]
    const res = await handleConnectorIngress(
      {
        connectors: list,
        route: (cs, event) => routeEvent(cs as never, event as never) as InstalledConnector | undefined,
        settings: async () => ({}),
        hostFor: k.hostFor,
        log: () => undefined,
      },
      new Request('https://vibase.test/connectors/acme-forms', { method: 'POST', body: '{}' }),
      'acme-forms',
    )
    expect(res.status).toBe(200)
    expect(handled).toEqual(['claimant'])
  })

  it('a provider whose only connector contributes presets and has no ingress is 404', async () => {
    const res = await handleConnectorIngress(
      {
        connectors: [presetOnly],
        route: () => undefined,
        settings: async () => ({}),
        hostFor: k.hostFor,
        log: () => undefined,
      },
      new Request('https://vibase.test/connectors/acme-forms', { method: 'POST', body: '{}' }),
      'acme-forms',
    )
    expect(res.status).toBe(404)
  })
})
