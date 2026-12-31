import { describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from './index.js'
import type { ConnectAnswer, ConnectInput } from './index.js'

// CHN1066 D4 group 1: the declarations are frozen markers and a connector carries its provider by reference.
const provider = defineProvider({ id: 'acme' })
const connect = async (input: ConnectInput): Promise<ConnectAnswer> => ({
  account_id: input.address,
  capabilities: input.capabilities,
})

describe('CHN1066 D4 declarations', () => {
  it('defineProvider returns a frozen vibase.provider of contract version 1', () => {
    expect(provider).toMatchObject({ kind: 'vibase.provider', version: 1, id: 'acme' })
    expect(Object.isFrozen(provider)).toBe(true)
  })
  it('defineConnector returns a frozen vibase.connector of contract version 1, with the provider by reference', () => {
    const c = defineConnector({ id: 'acme-mail', provider, channels: ['email'], capabilities: ['capture'], connect })
    expect(c).toMatchObject({ kind: 'vibase.connector', version: 1, id: 'acme-mail' })
    expect(Object.isFrozen(c)).toBe(true)
    expect(c.provider).toBe(provider)
  })
  it('two connectors of one provider share the one provider object', () => {
    const a = defineConnector({ id: 'a', provider, channels: ['email'], capabilities: ['send'], connect })
    const b = defineConnector({ id: 'b', provider, channels: ['email'], capabilities: ['send'], connect })
    expect(a.provider).toBe(b.provider)
  })
  it('does not freeze or alter the config the caller passed in', () => {
    const config = { id: 'x', provider, channels: ['email'] as const, capabilities: ['capture'] as const, connect }
    defineConnector({ ...config })
    expect(Object.isFrozen(config)).toBe(false)
  })
})

// API1093 group 1 (D33): the run-time half of the declaration's union, for a declaration that got past the types.
describe('API1093 D33 inbound declarations', () => {
  const verify = async () => true
  it('a connector that only contributes presets is a frozen declaration with no connect, channels or capabilities', () => {
    const c = defineConnector({ id: 'tally', provider, inbound: { tally: { verify, unsigned: true } } })
    expect(c).toMatchObject({ kind: 'vibase.connector', version: 1, id: 'tally' })
    expect(Object.isFrozen(c)).toBe(true)
    expect(c.connect).toBeUndefined()
    expect(Object.keys(c.inbound)).toEqual(['tally'])
  })
  it('a connector with a connection may carry presets beside it', () => {
    const c = defineConnector({
      id: 'a',
      provider,
      channels: ['email'],
      capabilities: ['capture'],
      connect,
      inbound: { x: { verify } },
    })
    expect(c.connect).toBe(connect)
    expect(Object.keys(c.inbound ?? {})).toEqual(['x'])
  })
  it('throws for a declaration with neither connect nor inbound', () => {
    expect(() => defineConnector({ id: 'neither', provider } as never)).toThrow(
      'declare connect (with channels and capabilities) or inbound',
    )
  })
  it('throws for connect without channels and capabilities, and for channels without connect', () => {
    expect(() => defineConnector({ id: 'p', provider, connect } as never)).toThrow(
      'connect needs channels and capabilities',
    )
    expect(() =>
      defineConnector({ id: 'q', provider, channels: ['email'], inbound: { a: { verify } } } as never),
    ).toThrow('channels and capabilities need connect')
  })
  it.each(['Tally', '1tally', 'tally_forms', '', 'a'.repeat(41), '-tally'])(
    'throws for the inbound key %j, outside the name pattern',
    (name) => {
      expect(() => defineConnector({ id: 'k', provider, inbound: { [name]: { verify } } } as never)).toThrow(
        'is not an integration name',
      )
    },
  )
  it('accepts the longest name the pattern allows', () => {
    expect(() => defineConnector({ id: 'k', provider, inbound: { ['a'.repeat(40)]: { verify } } })).not.toThrow()
  })

  // [[CHN213]] D5, D6: a connector may declare the kind of its address and its connections' default contact policy.
  it('keeps address_kind and contact_creation as declared', () => {
    const c = defineConnector({
      id: 'dm',
      provider,
      channels: ['whatsapp'],
      capabilities: ['capture'],
      address_kind: 'phone',
      contact_creation: 'none',
      connect,
    })
    expect(c).toMatchObject({ address_kind: 'phone', contact_creation: 'none', channels: ['whatsapp'] })
  })
  it.each(['sms', '', 'PHONE'])('throws for the address_kind %j', (kind) => {
    expect(() =>
      defineConnector({
        id: 'dm',
        provider,
        channels: ['whatsapp'],
        capabilities: ['capture'],
        address_kind: kind,
        connect,
      } as never),
    ).toThrow('address_kind')
  })
  it.each(['always', '', 'Sent'])('throws for the contact_creation %j', (policy) => {
    expect(() =>
      defineConnector({
        id: 'dm',
        provider,
        channels: ['email'],
        capabilities: ['capture'],
        contact_creation: policy,
        connect,
      } as never),
    ).toThrow('contact_creation')
  })

  // [[CHN1178]] D3: an optional `sync` handler, a function when declared.
  it('keeps a declared sync and accepts a declaration without one', () => {
    const sync = async () => {}
    const base = { id: 'm', provider, channels: ['email'], capabilities: ['capture'], connect } as const
    expect(defineConnector({ ...base, sync })).toMatchObject({ sync })
    expect('sync' in defineConnector({ ...base })).toBe(false)
  })
  it.each([true, 'yes', {}, null])('throws for a sync of %j', (value) => {
    expect(() =>
      defineConnector({
        id: 'm',
        provider,
        channels: ['email'],
        capabilities: ['capture'],
        connect,
        sync: value,
      } as never),
    ).toThrow('sync is a function')
  })
})

// CHN211 D3: the run-time half of the declaration's union for the OAuth form.
describe('CHN211 D3 authorize and complete', () => {
  const authorize = async (input: { state: string }) => ({ url: input.state })
  const complete = async (input: { code: string; capabilities: readonly string[] }) => ({
    account_id: input.code,
    address: 'a@example.test',
    capabilities: input.capabilities,
    credential: {},
  })
  it('a connector with authorize and complete is a frozen declaration that carries both by reference', () => {
    const c = defineConnector({
      id: 'o',
      provider,
      channels: ['email'],
      capabilities: ['capture'],
      authorize,
      complete,
    } as never) as unknown as { authorize: unknown; complete: unknown; connect?: unknown }
    expect(Object.isFrozen(c)).toBe(true)
    expect(c.authorize).toBe(authorize)
    expect(c.complete).toBe(complete)
    expect(c.connect).toBeUndefined()
  })
  it('throws for authorize without complete and for complete without authorize', () => {
    expect(() =>
      defineConnector({ id: 'o', provider, channels: ['email'], capabilities: ['capture'], authorize } as never),
    ).toThrow('authorize needs complete')
    expect(() =>
      defineConnector({ id: 'o', provider, channels: ['email'], capabilities: ['capture'], complete } as never),
    ).toThrow('complete needs authorize')
  })
  it('throws for channels and capabilities with neither connect nor authorize', () => {
    expect(() =>
      defineConnector({
        id: 'o',
        provider,
        channels: ['email'],
        capabilities: ['capture'],
        inbound: { a: { verify: async () => true } },
      } as never),
    ).toThrow('channels and capabilities need connect')
  })
  it('throws for authorize with complete and no channels or capabilities', () => {
    expect(() => defineConnector({ id: 'o', provider, authorize, complete } as never)).toThrow(
      'authorize needs channels and capabilities',
    )
  })
})
