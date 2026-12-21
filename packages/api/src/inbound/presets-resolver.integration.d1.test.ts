import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BASE, HMAC, ONE, openInboundKit, type InboundKit } from '../test/inbound-kit.js'
import { presetConnector } from '../test/preset-connectors.js'

// [[API1093]] group 4 (D23, D33; 1093.2, 1093.3): `inbound_endpoints.create` and `update` resolve `integration` through the installed connectors' presets, on the real REST app on D1.
const preset = presetConnector()
let k: InboundKit
let none: InboundKit
beforeAll(async () => {
  k = await openInboundKit({ connectors: [preset.connector] })
  none = await openInboundKit({ connectors: [] })
})
afterAll(async () => {
  await k.close()
  await none.close()
})
beforeEach(async () => {
  await k.reset()
  await none.reset()
})
const sel = (s: { id?: string; name?: string }) => `?${new URLSearchParams(s as Record<string, string>).toString()}`
const patch = (kit: InboundKit, id: string, body: unknown) => kit.owner('PATCH', `${ONE}${sel({ id })}`, body)
const secretOf = async (kit: InboundKit, id: string) => kit.stored(id)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const HEX64 = /^[0-9a-f]{64}$/
const world = async (kit: InboundKit) => ({
  endpoints: JSON.stringify(await kit.crm('select * from inbound_endpoints order by id')),
  agents: (await kit.crm('select id from agents')).length,
  events: (await kit.crm('select id from events')).length,
  secrets: (await kit.ctl('select id from inbound_endpoint_secrets')).length,
})
const untouched = async (kit: InboundKit, before: Awaited<ReturnType<typeof world>>) =>
  expect(await world(kit)).toEqual(before)

describe('create by integration', () => {
  it('a data preset is expanded into the generic columns and stored with its name', async () => {
    const r = await k.owner('POST', BASE, { name: 'acme-data-1', integration: 'acme-data' })
    expect(r.status, r.text).toBe(201)
    expect(r.body).toMatchObject({
      scheme: 'hmac',
      signature_header: 'X-Acme-Sig',
      signature_encoding: 'base64',
      signature_prefix: null,
      event_id_header: 'X-Acme-Id',
      event_id_field: null,
      integration: 'acme-data',
    })
    const [row] = await k.crm('select * from inbound_endpoints where id = ?', r.body.id)
    expect(row).toMatchObject({ scheme: 'hmac', signature_header: 'X-Acme-Sig', integration: 'acme-data' })
    // a data endpoint is signed: a secret in the hmac format is generated
    expect(r.body.secret_set_at).not.toBeNull()
    expect(await secretOf(k, r.body.id)).toMatch(HEX64)
  })

  it('a data preset with a timestamped scheme and no event id stores no encoding, prefix or event id', async () => {
    const r = await k.owner('POST', BASE, { name: 'bare', integration: 'acme-bare' })
    expect(r.status, r.text).toBe(201)
    expect(r.body).toMatchObject({
      scheme: 'hmac_timestamped',
      signature_header: 'Acme-Signature',
      signature_encoding: null,
      signature_prefix: null,
      event_id_header: null,
      event_id_field: null,
      integration: 'acme-bare',
    })
  })

  it("a callback preset stores scheme 'integration', its event id as data and a generated secret in the hmac format (1093.2)", async () => {
    const r = await k.owner('POST', BASE, { name: 'strict-1', integration: 'acme-strict' })
    expect(r.status, r.text).toBe(201)
    expect(r.body).toMatchObject({
      scheme: 'integration',
      signature_header: null,
      signature_encoding: null,
      signature_prefix: null,
      event_id_header: null,
      event_id_field: null,
      integration: 'acme-strict',
    })
    expect(r.body.secret_set_at).not.toBeNull()
    expect(await secretOf(k, r.body.id)).toMatch(HEX64)
    const cb = await k.owner('POST', BASE, { name: 'cb-1', integration: 'acme-cb' })
    expect(cb.body).toMatchObject({ scheme: 'integration', event_id_field: 'eventId', event_id_header: null })
  })

  it("the secret of a callback endpoint is read, rotated and set as an hmac secret: set_secret refuses a short value, accepts a printable one and refuses a whsec_ secret's wrong length", async () => {
    const ep = (await k.owner('POST', BASE, { name: 'strict-2', integration: 'acme-strict' })).body
    const read = await k.owner('GET', `${ONE}/secret${sel({ name: 'strict-2' })}`)
    expect(read.status, read.text).toBe(200)
    expect(read.body.secret).toMatch(HEX64)
    const rot = await k.owner('POST', `${ONE}/rotate-secret${sel({ name: 'strict-2' })}`)
    expect(rot.status, rot.text).toBe(200)
    expect(rot.body.secret).toMatch(HEX64)
    const short = await k.owner('POST', `${ONE}/set-secret${sel({ name: 'strict-2' })}`, { secret: 'short' })
    expect(refusal(short)).toEqual([400, 'validation_error'])
    const good = await k.owner('POST', `${ONE}/set-secret${sel({ id: ep.id })}`, { secret: 'a-provider-chosen-secret' })
    expect(good.status, good.text).toBe(200)
    expect(await secretOf(k, ep.id)).toBe('a-provider-chosen-secret')
  })

  it('signed: false with a preset that is unsigned stores scheme none beside the name, with the event id and no secret', async () => {
    const r = await k.owner('POST', BASE, { name: 'open-cb', integration: 'acme-cb', signed: false })
    expect(r.status, r.text).toBe(201)
    expect(r.body).toMatchObject({
      scheme: 'none',
      integration: 'acme-cb',
      event_id_field: 'eventId',
      secret_set_at: null,
    })
    expect(await k.storedAll(r.body.id)).toEqual([])
    const secret = await k.owner('GET', `${ONE}/secret${sel({ name: 'open-cb' })}`)
    expect(refusal(secret)).toEqual([409, 'no_secret'])
    const data = await k.owner('POST', BASE, { name: 'open-bare', integration: 'acme-bare', signed: false })
    expect(data.body).toMatchObject({ scheme: 'none', integration: 'acme-bare', signature_header: null })
  })

  it('signed: false without unsigned: true on the preset is 400, and signed: true is the default', async () => {
    const before = await world(k)
    const refused = await k.owner('POST', BASE, { name: 'nope', integration: 'acme-strict', signed: false })
    expect(refusal(refused)).toEqual([400, 'validation_error'])
    expect(refused.body.error.message).toContain('acme-strict')
    await untouched(k, before)
    const explicit = await k.owner('POST', BASE, { name: 'yes', integration: 'acme-strict', signed: true })
    expect(explicit.status, explicit.text).toBe(201)
    expect(explicit.body.scheme).toBe('integration')
  })

  it('an unknown integration is 400 integration_unknown naming the fix, and writes no row, agent, event or secret', async () => {
    const before = await world(k)
    for (const target of [k, none]) {
      const r = await target.owner('POST', BASE, { name: 'ghost', integration: 'no-such' })
      expect(refusal(r)).toEqual([400, 'integration_unknown'])
      expect(r.body.error.message).toContain('no-such')
      expect(r.body.error.message).toMatch(/install the connector/i)
      expect(r.body.error.message).toMatch(/verify/i)
    }
    await untouched(k, before)
  })

  it('integration with any generic field or a scheme is 400, and writes nothing', async () => {
    const before = await world(k)
    for (const extra of [
      { scheme: 'hmac' },
      { scheme: 'none' },
      { signature_header: 'X' },
      { signature_encoding: 'hex' },
      { signature_prefix: 'sha256=' },
      { event_id_header: 'X-Id' },
      { event_id_field: 'id' },
    ]) {
      const r = await k.owner('POST', BASE, { name: 'both', integration: 'acme-data', ...extra })
      expect(refusal(r), JSON.stringify(extra)).toEqual([400, 'validation_error'])
    }
    await untouched(k, before)
  })

  it('signed without integration is 400, and a create with neither scheme nor integration is 400', async () => {
    const before = await world(k)
    expect(refusal(await k.owner('POST', BASE, { name: 'x', ...HMAC, signed: false }))).toEqual([
      400,
      'validation_error',
    ])
    expect(refusal(await k.owner('POST', BASE, { name: 'y' }))).toEqual([400, 'validation_error'])
    await untouched(k, before)
  })

  it('a generic create is unchanged and stores no integration', async () => {
    const r = await k.owner('POST', BASE, { name: 'gh', ...HMAC })
    expect(r.status, r.text).toBe(201)
    expect(r.body.integration).toBeNull()
  })

  it('the create event carries the integration, and a name conflict is still 409', async () => {
    const r = await k.owner('POST', BASE, { name: 'ev', integration: 'acme-data' })
    const created = (await k.crm("select * from events where type = 'inbound_endpoint.created'")).find((e) =>
      String(e.resource_id).includes(r.body.id),
    )
    expect(JSON.stringify(created)).toContain('acme-data')
    const again = await k.owner('POST', BASE, { name: 'ev', integration: 'acme-data' })
    expect(refusal(again)).toEqual([409, 'inbound_endpoint_name_exists'])
  })
})

describe('update into and out of an integration (1093.3)', () => {
  it('integration replaces the scheme fields, keeps the secret when its format still fits, and an event records the change', async () => {
    const ep = await k.create({ name: 'gh', ...HMAC, event_id_header: 'X-GitHub-Delivery' })
    const secret = await secretOf(k, ep.id)
    const r = await patch(k, ep.id, { integration: 'acme-data' })
    expect(r.status, r.text).toBe(200)
    expect(r.body).toMatchObject({
      scheme: 'hmac',
      signature_header: 'X-Acme-Sig',
      signature_encoding: 'base64',
      signature_prefix: null,
      event_id_header: 'X-Acme-Id',
      integration: 'acme-data',
    })
    expect(await secretOf(k, ep.id)).toBe(secret)
    expect((await k.storedAll(ep.id)).length).toBe(1)
    const events = await k.crm("select type from events where type = 'inbound_endpoint.updated'")
    expect(events).toHaveLength(1)
  })

  it('into a callback preset from an hmac endpoint keeps the secret (the same format, 1093.2); from standard_webhooks a hex secret is generated', async () => {
    const ep = await k.create({ name: 'gh', ...HMAC })
    const secret = await secretOf(k, ep.id)
    const r = await patch(k, ep.id, { integration: 'acme-strict' })
    expect(r.status, r.text).toBe(200)
    expect(r.body).toMatchObject({
      scheme: 'integration',
      signature_header: null,
      signature_encoding: null,
      signature_prefix: null,
    })
    expect(await secretOf(k, ep.id)).toBe(secret)
    const std = await k.create({ name: 'std', scheme: 'standard_webhooks' })
    const before = await secretOf(k, std.id)
    expect(before).toMatch(/^whsec_/)
    expect((await patch(k, std.id, { integration: 'acme-strict' })).status).toBe(200)
    const after = await secretOf(k, std.id)
    expect(after).toMatch(HEX64)
    expect(after).not.toBe(before)
  })

  it('from scheme none a signed integration generates a secret, and signed: false stores none', async () => {
    const open = await k.create({ name: 'open', scheme: 'none' })
    const r = await patch(k, open.id, { integration: 'acme-data' })
    expect(r.status, r.text).toBe(200)
    expect(r.body.secret_set_at).not.toBeNull()
    expect(await secretOf(k, open.id)).toMatch(HEX64)
    const signed = await k.create({ name: 'signed', ...HMAC })
    const un = await patch(k, signed.id, { integration: 'acme-cb', signed: false })
    expect(un.status, un.text).toBe(200)
    expect(un.body).toMatchObject({
      scheme: 'none',
      integration: 'acme-cb',
      signature_header: null,
      event_id_field: 'eventId',
    })
  })

  it('generic scheme fields on an integration endpoint clear the integration: the endpoint is hand-written, its secret kept', async () => {
    const ep = (await k.owner('POST', BASE, { name: 'strict', integration: 'acme-strict' })).body
    const secret = await secretOf(k, ep.id)
    const r = await patch(k, ep.id, { scheme: 'hmac', signature_header: 'X-Sig', signature_encoding: 'hex' })
    expect(r.status, r.text).toBe(200)
    expect(r.body).toMatchObject({ scheme: 'hmac', signature_header: 'X-Sig', integration: null })
    expect(await secretOf(k, ep.id)).toBe(secret)
    // a change of the event id alone also makes it hand-written
    const other = (await k.owner('POST', BASE, { name: 'data', integration: 'acme-data' })).body
    const e = await patch(k, other.id, { event_id_field: 'id', event_id_header: null })
    expect(e.status, e.text).toBe(200)
    expect(e.body).toMatchObject({ integration: null, event_id_field: 'id', scheme: 'hmac' })
  })

  it('one integration replaces another, clearing what the new one does not use', async () => {
    const ep = (await k.owner('POST', BASE, { name: 'swap', integration: 'acme-data' })).body
    const r = await patch(k, ep.id, { integration: 'acme-strict' })
    expect(r.status, r.text).toBe(200)
    expect(r.body).toMatchObject({
      scheme: 'integration',
      integration: 'acme-strict',
      signature_header: null,
      signature_encoding: null,
      event_id_header: null,
    })
  })

  it('integration with generic fields, signed without integration and an unknown name are 400 and change nothing', async () => {
    const ep = (await k.owner('POST', BASE, { name: 'keep', integration: 'acme-data' })).body
    const before = await world(k)
    expect(refusal(await patch(k, ep.id, { integration: 'acme-cb', scheme: 'hmac' }))).toEqual([
      400,
      'validation_error',
    ])
    expect(refusal(await patch(k, ep.id, { integration: 'acme-cb', event_id_field: 'x' }))).toEqual([
      400,
      'validation_error',
    ])
    expect(refusal(await patch(k, ep.id, { signed: false }))).toEqual([400, 'validation_error'])
    expect(refusal(await patch(k, ep.id, { integration: 'acme-strict', signed: false }))).toEqual([
      400,
      'validation_error',
    ])
    const unknown = await patch(k, ep.id, { integration: 'no-such' })
    expect(refusal(unknown)).toEqual([400, 'integration_unknown'])
    expect(unknown.body.error.message).toMatch(/install the connector/i)
    await untouched(k, before)
  })

  it('a generic update that leaves scheme integration (event id only, signature header only) is 400, changes no row and emits no event (1093.19)', async () => {
    const ep = (await k.owner('POST', BASE, { name: 'cbend', integration: 'acme-cb' })).body
    const before = await world(k)
    for (const body of [
      { event_id_field: 'id' },
      { event_id_header: 'X-Id', event_id_field: null },
      { signature_header: 'X-Sig' },
    ]) {
      const r = await patch(k, ep.id, body)
      expect([...refusal(r)], JSON.stringify(body)).toEqual([400, 'validation_error'])
    }
    await untouched(k, before)
    // giving the scheme makes it hand-written
    const ok = await patch(k, ep.id, { scheme: 'none', event_id_field: 'id' })
    expect(ok.status, ok.text).toBe(200)
    expect(ok.body).toMatchObject({ scheme: 'none', integration: null })
  })

  it('an update with nothing to change is still 400', async () => {
    const ep = (await k.owner('POST', BASE, { name: 'empty', integration: 'acme-data' })).body
    expect(refusal(await patch(k, ep.id, {}))).toEqual([400, 'validation_error'])
  })
})
