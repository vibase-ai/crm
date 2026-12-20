import { describe, expect, it } from 'vitest'
import { defineAutomation, eventId, hmac, hmacTimestamped, inbound, none, standardWebhooks } from './index.js'

// API1094 group 1 (D1, D2, D18, D24): `inbound()` and the builders give plain data; each refusal throws and names its field.
const scopes = ['events:read', 'inbound_webhooks:read'] as const
const messageOf = (fn: () => unknown): string => {
  try {
    fn()
  } catch (e) {
    if (e instanceof Error) return e.message
  }
  throw new Error('nothing was thrown')
}

describe('inbound(): the declaration forms (D1, D2)', () => {
  it('a reference is { name } and nothing else', () => {
    expect(inbound('tally-demo')).toEqual({ name: 'tally-demo' })
    expect(Object.keys(inbound('tally-demo'))).toEqual(['name'])
  })

  it('a preset declaration is { name, integration } and carries signed only when given', () => {
    expect(inbound('tally-demo', { integration: 'tally' })).toEqual({ name: 'tally-demo', integration: 'tally' })
    expect(inbound('tally-demo', { integration: 'tally', signed: false })).toEqual({
      name: 'tally-demo',
      integration: 'tally',
      signed: false,
    })
    expect('signed' in inbound('a', { integration: 'tally' })).toBe(false)
  })

  it('a hand-written declaration expands the verify builder and the event id into the endpoint fields', () => {
    expect(
      inbound('github', {
        verify: hmac({ header: 'X-Hub-Signature-256', encoding: 'hex', prefix: 'sha256=' }),
        eventId: eventId({ header: 'X-GitHub-Delivery' }),
      }),
    ).toEqual({
      name: 'github',
      scheme: 'hmac',
      signature_header: 'X-Hub-Signature-256',
      signature_encoding: 'hex',
      signature_prefix: 'sha256=',
      event_id_header: 'X-GitHub-Delivery',
    })
    expect(
      inbound('stripe', { verify: hmacTimestamped({ header: 'Stripe-Signature' }), eventId: eventId({ field: 'id' }) }),
    ).toEqual({
      name: 'stripe',
      scheme: 'hmac_timestamped',
      signature_header: 'Stripe-Signature',
      event_id_field: 'id',
    })
    expect(inbound('svix', { verify: standardWebhooks() })).toEqual({ name: 'svix', scheme: 'standard_webhooks' })
    expect(inbound('hook', { verify: none(), eventId: eventId({ field: 'data.id' }) })).toEqual({
      name: 'hook',
      scheme: 'none',
      event_id_field: 'data.id',
    })
  })

  it('the builders are plain data', () => {
    expect(hmac({ header: 'X-Sig', encoding: 'base64' })).toEqual({
      scheme: 'hmac',
      signature_header: 'X-Sig',
      signature_encoding: 'base64',
    })
    expect(none()).toEqual({ scheme: 'none' })
    expect(standardWebhooks()).toEqual({ scheme: 'standard_webhooks' })
    expect(eventId({ field: 'eventId' })).toEqual({ event_id_field: 'eventId' })
  })
})

describe('inbound(): refusals name the field (D2)', () => {
  it.each([
    ['a name outside the pattern', () => inbound('Bad_Name'), /name/],
    ['a name of 41 characters', () => inbound(`a${'b'.repeat(40)}`), /name/],
    [
      'verify together with integration',
      () => inbound('a', { integration: 'tally', verify: none() } as never),
      /verify/,
    ],
    ['signed without integration', () => inbound('a', { signed: false } as never), /signed/],
    ['signed with verify', () => inbound('a', { verify: none(), signed: false } as never), /signed/],
    [
      'eventId with integration',
      () => inbound('a', { integration: 'tally', eventId: eventId({ field: 'x' }) } as never),
      /eventId/,
    ],
    ['a bad integration name', () => inbound('a', { integration: 'Tally!' }), /integration/],
    ['a bad header', () => hmac({ header: 'X Sig', encoding: 'hex' }), /header/],
    ['a bad encoding', () => hmac({ header: 'X-Sig', encoding: 'base32' as never }), /encoding/],
    ['a bad prefix', () => hmac({ header: 'X-Sig', encoding: 'hex', prefix: '' }), /prefix/],
    ['an event id path of four segments', () => eventId({ field: 'a.b.c.d' }), /field/],
    [
      'an event id naming both a header and a field',
      () => eventId({ header: 'X-Id', field: 'id' } as never),
      /eventId/,
    ],
  ])('%s', (_name, fn, field) => {
    expect(messageOf(fn)).toMatch(field)
  })

  it('a hand-written entry of a declaration is checked again by defineAutomation, naming the field', () => {
    const bad = { name: 'a', scheme: 'hmac', signature_header: 'bad header', signature_encoding: 'hex' } as never
    expect(messageOf(() => defineAutomation({ on: [bad], scopes: [...scopes] }))).toMatch(/signature_header/)
  })
})

describe('defineAutomation with inbound() entries (D18, D24)', () => {
  it('on holds the one event type the run receives, and inbound the entries in order', () => {
    const a = defineAutomation({
      on: [inbound('tally-demo', { integration: 'tally' }), inbound('other')],
      scopes: [...scopes],
    })
    expect(a.on).toEqual(['inbound_webhook.received'])
    expect(a.inbound).toEqual([{ name: 'tally-demo', integration: 'tally' }, { name: 'other' }])
    expect(Object.isFrozen(a.inbound)).toBe(true)
    expect(a.where).toBeUndefined()
  })

  it('an automation of event types carries no inbound key', () => {
    const a = defineAutomation({ on: ['contact.created'], scopes: ['events:read'] })
    expect('inbound' in a).toBe(false)
  })

  it('refuses event types and entries in one on, naming on', () => {
    const mixed = ['contact.created', inbound('a')] as unknown as readonly ['contact.created']
    expect(messageOf(() => defineAutomation({ on: mixed, scopes: [...scopes] }))).toMatch(/on .*both|on .*mix/)
  })

  it('refuses one endpoint name twice in one on, naming the name', () => {
    const msg = messageOf(() =>
      defineAutomation({ on: [inbound('a'), inbound('a', { integration: 'tally' })], scopes: [...scopes] }),
    )
    expect(msg).toMatch(/on/)
    expect(msg).toContain('"a"')
  })

  it('refuses a where that names endpoint, naming where.endpoint', () => {
    expect(
      messageOf(() => defineAutomation({ on: [inbound('a')], scopes: [...scopes], where: { endpoint: 'a' } as never })),
    ).toMatch(/where\.endpoint/)
  })

  it('keeps its own where on another field of the receipt', () => {
    const a = defineAutomation({ on: [inbound('a')], scopes: [...scopes], where: { verified: true } as never })
    expect(a.where).toEqual({ verified: ['eq.true'] })
  })
})
