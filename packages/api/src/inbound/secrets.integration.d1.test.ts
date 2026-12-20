import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BASE, HMAC, ONE, openInboundKit, type InboundKit } from '../test/inbound-kit.js'

// [[API1095]] groups 3 to 5 (D5): the generated secrets on create and update (1095.3, 1095.4), the three secret operations (1095.5, 1095.8) and that the plaintext never leaves them.
const T0 = Date.parse('2026-12-20T10:00:00.000Z')
const HOUR = 3_600_000
let now = T0
let k: InboundKit
let keyless: InboundKit
beforeAll(async () => {
  k = await openInboundKit({ clock: () => new Date(now) })
  keyless = await openInboundKit({ key: null, clock: () => new Date(now) })
})
afterAll(async () => {
  await k.close()
  await keyless.close()
})
beforeEach(async () => {
  now = T0
  await k.reset()
  await keyless.reset()
})
const tick = (ms: number) => {
  now += ms
}
const sel = (s: { id?: string; name?: string }) => `?${new URLSearchParams(s as Record<string, string>).toString()}`
const secret = (s: { id?: string; name?: string }, scopes?: string[], kit = k) =>
  kit.owner('GET', `${ONE}/secret${sel(s)}`, undefined, scopes)
const rotate = (s: { id?: string; name?: string }, scopes?: string[], kit = k) =>
  kit.owner('POST', `${ONE}/rotate-secret${sel(s)}`, undefined, scopes)
const setSecret = (s: { id?: string; name?: string }, value: unknown, scopes?: string[], kit = k) =>
  kit.owner('POST', `${ONE}/set-secret${sel(s)}`, { secret: value }, scopes)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const STANDARD = /^whsec_[A-Za-z0-9+/]{43}=$/
const PRINTABLE = /^[\x21-\x7e]{16,1024}$/
const rowsOf = (id: string) =>
  k.ctl('select * from inbound_endpoint_secrets where endpoint_id = ? order by created_at, id', id)
const audit = (id: string) =>
  k.ctl('select action, target_type, detail from control_audit where target_id = ? order by id', id)
const NONE_IN_CONTROL = async (kit: InboundKit) => ({
  secrets: (await kit.ctl('select id from inbound_endpoint_secrets')).length,
  audit: (await kit.ctl('select id from control_audit')).length,
})

describe('3. generated secrets on create and update (1095.3, 1095.4)', () => {
  it('a signed create stores one sealed secret in its scheme format, answers no plaintext and secret_set_at; none stores none', async () => {
    const std = await k.create({ name: 'std', scheme: 'standard_webhooks' })
    const hmac = await k.create({ name: 'gh', ...HMAC })
    const ts = await k.create({ name: 'stripe', scheme: 'hmac_timestamped', signature_header: 'Stripe-Signature' })
    const none = await k.create({ name: 'open', scheme: 'none' })
    const s = await k.storedAll(std.id)
    expect(s).toHaveLength(1)
    expect(s[0]).toMatch(STANDARD)
    expect(Buffer.from(s[0]!.slice(6), 'base64')).toHaveLength(32)
    for (const ep of [hmac, ts]) {
      const stored = await k.storedAll(ep.id)
      expect(stored).toHaveLength(1)
      expect(stored[0]).toMatch(/^[0-9a-f]{64}$/)
      expect(stored[0]).toMatch(PRINTABLE)
    }
    expect(await k.storedAll(none.id)).toEqual([])
    for (const ep of [std, hmac, ts]) {
      expect(ep.secret_set_at).toBe(new Date(T0).toISOString())
      expect(JSON.stringify(ep)).not.toContain((await k.stored(ep.id))!)
    }
    expect(none.secret_set_at).toBeNull()
    expect(Object.keys(std).filter((x) => /secret/.test(x))).toEqual(['secret_set_at'])
    // the sealed text is not the plaintext
    expect((await rowsOf(std.id))[0]!.sealed).not.toContain(s[0])
    expect((await rowsOf(std.id))[0]).toMatchObject({ key_version: 3, created_by: k.e.userId })
    expect((await audit(std.id)).map((a) => a.action)).toEqual(['inbound_endpoint.secret_generated'])
  })

  it('generated secrets are not repeated', async () => {
    const a = await k.create({ name: 'a', ...HMAC })
    const b = await k.create({ name: 'b', ...HMAC })
    expect(await k.stored(a.id)).not.toBe(await k.stored(b.id))
  })

  it('a control plane failure after the unit leaves the endpoint, answers 201 with secret_set_at null and logs the endpoint name, never the secret; rotate_secret then makes it whole', async () => {
    k.failWrites.on = true
    const r = await k.owner('POST', BASE, { name: 'flaky', ...HMAC })
    expect(r.status).toBe(201)
    expect(r.body.secret_set_at).toBeNull()
    expect(k.logs.join('\n')).toContain('flaky')
    expect(await k.crm("select name from inbound_endpoints where name = 'flaky'")).toHaveLength(1)
    expect(await rowsOf(r.body.id)).toEqual([])
    k.failWrites.on = false
    expect((await secret({ id: r.body.id })).status).toBe(409)
    const made = await rotate({ id: r.body.id })
    expect(made.status).toBe(200)
    expect(made.body.previous_valid_until).toBeNull()
    expect(await k.stored(r.body.id)).toBe(made.body.secret)
    expect((await k.owner('GET', `${ONE}${sel({ id: r.body.id })}`)).body.secret_set_at).toBe(
      new Date(T0).toISOString(),
    )
  })

  it('with no CREDENTIALS_KEY a signed create answers 501 and writes nothing in either database; none creates', async () => {
    const before = await NONE_IN_CONTROL(keyless)
    const crmBefore = await keyless.crm('select count(*) as n from inbound_endpoints')
    const r = await keyless.owner('POST', BASE, { name: 'x', ...HMAC })
    expect(refusal(r)).toEqual([501, 'webhooks_not_configured'])
    expect(await NONE_IN_CONTROL(keyless)).toEqual(before)
    expect(await keyless.crm('select count(*) as n from inbound_endpoints')).toEqual(crmBefore)
    expect(await keyless.crm('select count(*) as n from agents where name = ?', 'x')).toEqual([{ n: 0 }])
    expect((await keyless.owner('POST', BASE, { name: 'open', scheme: 'none' })).status).toBe(201)
  })

  it('an update keeps the secret across hmac and hmac_timestamped, generates one for none to hmac, and a whsec_ one for hmac to standard_webhooks (and back)', async () => {
    const ep = await k.create({ name: 'mover', scheme: 'none' })
    expect(ep.secret_set_at).toBeNull()
    tick(HOUR)
    const toHmac = await k.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, {
      scheme: 'hmac',
      signature_header: 'X-Sig',
      signature_encoding: 'hex',
    })
    expect(toHmac.status).toBe(200)
    const first = (await k.stored(ep.id))!
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(toHmac.body.secret_set_at).toBe(new Date(now).toISOString())
    tick(HOUR)
    const toTs = await k.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, {
      scheme: 'hmac_timestamped',
      signature_encoding: null,
      signature_prefix: null,
    })
    expect(toTs.status).toBe(200)
    expect(await k.storedAll(ep.id)).toEqual([first])
    expect(toTs.body.secret_set_at).toBe(new Date(T0 + HOUR).toISOString())
    tick(HOUR)
    const toStd = await k.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, {
      scheme: 'standard_webhooks',
      signature_header: null,
    })
    expect(toStd.status).toBe(200)
    const all = await k.storedAll(ep.id)
    expect(all).toHaveLength(2)
    expect(all[1]).toMatch(STANDARD)
    expect(toStd.body.secret_set_at).toBe(new Date(now).toISOString())
    tick(HOUR)
    const back = await k.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, {
      scheme: 'hmac',
      signature_header: 'X-Sig',
      signature_encoding: 'hex',
    })
    expect(back.status).toBe(200)
    expect(await k.storedAll(ep.id)).toHaveLength(3)
    // an update that changes nothing about the scheme keeps it
    tick(HOUR)
    expect((await k.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, { event_id_header: 'X-Id' })).status).toBe(200)
    expect(await k.storedAll(ep.id)).toHaveLength(3)
  })

  it('an update of a signed endpoint that has no secret on record (a failed create) generates one', async () => {
    k.failWrites.on = true
    const ep = (await k.owner('POST', BASE, { name: 'late', ...HMAC })).body
    k.failWrites.on = false
    expect(await rowsOf(ep.id)).toEqual([])
    const r = await k.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, { event_id_header: 'X-Id' })
    expect(r.status).toBe(200)
    expect(await k.storedAll(ep.id)).toHaveLength(1)
    expect(r.body.secret_set_at).not.toBeNull()
  })

  it('an update into a signed scheme with no CREDENTIALS_KEY is 501 before any write: the row keeps scheme none and no inbound_endpoint.updated is emitted (1095.31)', async () => {
    const ep = await keyless.create({ name: 'o', scheme: 'none' })
    const events = async () =>
      (await keyless.crm("select id from events where type = 'inbound_endpoint.updated'")).length
    const before = await events()
    const r = await keyless.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, {
      scheme: 'hmac_timestamped',
      signature_header: 'Sig',
    })
    expect(refusal(r)).toEqual([501, 'webhooks_not_configured'])
    expect((await keyless.crm('select scheme from inbound_endpoints where id = ?', ep.id))[0]).toEqual({
      scheme: 'none',
    })
    expect(await events()).toBe(before)
    // an update that sets no signed scheme still applies without a key
    expect((await keyless.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, { event_id_header: 'X-Id' })).status).toBe(200)
  })

  it('an update whose store write fails after commit is 200 with secret_set_at null, logged by endpoint name, no secret row', async () => {
    const ep = await k.create({ name: 'flaky-up', scheme: 'none' })
    k.failWrites.on = true
    const r = await k.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, {
      scheme: 'hmac',
      signature_header: 'X-Sig',
      signature_encoding: 'hex',
    })
    k.failWrites.on = false
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ scheme: 'hmac', secret_set_at: null })
    expect(k.logs.join('\n')).toContain('flaky-up')
    expect(await rowsOf(ep.id)).toEqual([])
  })
})

describe('4. the three operations: operation x outcome (1095.5, 1095.8, 1090.17)', () => {
  it('secret returns what create stored, by id and by name; secret_set_at is its created_at', async () => {
    const ep = await k.create({ name: 'gh', ...HMAC })
    const stored = (await k.stored(ep.id))!
    for (const s of [{ id: ep.id }, { name: 'gh' }]) {
      const r = await secret(s)
      expect(r.status).toBe(200)
      expect(r.body).toEqual({ secret: stored, secret_set_at: new Date(T0).toISOString() })
    }
    // a read writes no audit row
    expect((await audit(ep.id)).map((a) => a.action)).toEqual(['inbound_endpoint.secret_generated'])
  })

  it('rotate_secret makes the old one the previous: a new row, previous_valid_until = now + 24h, one audit row', async () => {
    const ep = await k.create({ name: 'gh', ...HMAC })
    const first = (await k.stored(ep.id))!
    tick(2 * HOUR)
    const r = await rotate({ name: 'gh' })
    expect(r.status).toBe(200)
    expect(r.body.previous_valid_until).toBe(new Date(now + 24 * HOUR).toISOString())
    expect(r.body.secret).toMatch(/^[0-9a-f]{64}$/)
    expect(await k.storedAll(ep.id)).toEqual([first, r.body.secret])
    expect((await secret({ id: ep.id })).body.secret).toBe(r.body.secret)
    expect((await audit(ep.id)).map((a) => a.action)).toEqual([
      'inbound_endpoint.secret_generated',
      'inbound_endpoint.secret_rotated',
    ])
    const std = await k.create({ name: 'std', scheme: 'standard_webhooks' })
    expect((await rotate({ id: std.id })).body.secret).toMatch(STANDARD)
  })

  it('set_secret stores the given value, never echoes it, answers secret_set_at and previous_valid_until', async () => {
    const ep = await k.create({ name: 'gh', ...HMAC })
    tick(HOUR)
    const given = 'a-secret-the-provider-gave-us-1234'
    const r = await setSecret({ id: ep.id }, given)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      secret_set_at: new Date(now).toISOString(),
      previous_valid_until: new Date(now + 24 * HOUR).toISOString(),
    })
    expect(r.text).not.toContain(given)
    expect(await k.stored(ep.id)).toBe(given)
    expect((await secret({ id: ep.id })).body.secret).toBe(given)
    expect((await audit(ep.id)).map((a) => a.action)).toEqual([
      'inbound_endpoint.secret_generated',
      'inbound_endpoint.secret_set',
    ])
  })

  it('set_secret checks the format by scheme: whsec_ + base64 of 24 to 64 bytes, or 16 to 1024 visible ASCII characters; else 400', async () => {
    const std = await k.create({ name: 'std', scheme: 'standard_webhooks' })
    const hmac = await k.create({ name: 'gh', ...HMAC })
    const b64 = (n: number) => `whsec_${Buffer.alloc(n, 7).toString('base64')}`
    for (const [id, value] of [
      [std.id, 'plain-text-not-whsec-1234'],
      [std.id, b64(23)],
      [std.id, b64(65)],
      [std.id, 'whsec_!!!not-base64!!!'],
      [hmac.id, 'short'],
      [hmac.id, 'has a space in it, 16+ chars'],
      [hmac.id, 'x'.repeat(1025)],
      [hmac.id, 'café-café-café-café'],
      [hmac.id, 12345],
      [hmac.id, ''],
    ] as const)
      expect(refusal(await setSecret({ id }, value)), String(value).slice(0, 30)).toEqual([400, 'validation_error'])
    for (const [id, value] of [
      [std.id, b64(24)],
      [std.id, b64(64)],
      [hmac.id, 'x'.repeat(16)],
      [hmac.id, 'y'.repeat(1024)],
    ] as const)
      expect((await setSecret({ id }, value)).status, String(value).slice(0, 30)).toBe(200)
    expect(await k.storedAll(hmac.id)).toHaveLength(3)
  })

  it('a none endpoint is 409 no_secret on all three; a signed endpoint with no secret is 409 on secret only', async () => {
    const none = await k.create({ name: 'open', scheme: 'none' })
    for (const r of [
      await secret({ id: none.id }),
      await rotate({ id: none.id }),
      await setSecret({ id: none.id }, 'x'.repeat(20)),
    ])
      expect(refusal(r)).toEqual([409, 'no_secret'])
    expect(await rowsOf(none.id)).toEqual([])
    k.failWrites.on = true
    const bare = (await k.owner('POST', BASE, { name: 'bare', ...HMAC })).body
    k.failWrites.on = false
    expect(refusal(await secret({ id: bare.id }))).toEqual([409, 'no_secret'])
    expect((await setSecret({ id: bare.id }, 'z'.repeat(20))).status).toBe(200)
    expect((await secret({ id: bare.id })).status).toBe(200)
  })

  it('an unknown or deleted endpoint is 404, by id and by name; both or neither selector is 400', async () => {
    const ep = await k.create({ name: 'gone', ...HMAC })
    const ghost = '0190b2c4-0000-7000-8000-00000000dead'
    expect((await k.owner('DELETE', `${ONE}${sel({ id: ep.id })}`)).status).toBe(204)
    for (const s of [{ id: ghost }, { name: 'nobody' }, { id: ep.id }, { name: 'gone' }]) {
      expect(refusal(await secret(s)), JSON.stringify(s)).toEqual([404, 'not_found'])
      expect(refusal(await rotate(s))).toEqual([404, 'not_found'])
      expect(refusal(await setSecret(s, 'x'.repeat(20)))).toEqual([404, 'not_found'])
    }
    const live = await k.create({ name: 'live', ...HMAC })
    for (const s of [{}, { id: live.id, name: 'live' }]) {
      expect(refusal(await secret(s))).toEqual([400, 'validation_error'])
      expect(refusal(await rotate(s))).toEqual([400, 'validation_error'])
      expect(refusal(await setSecret(s, 'x'.repeat(20)))).toEqual([400, 'validation_error'])
    }
    expect(await k.storedAll(live.id)).toHaveLength(1)
  })

  it('403 under inbound_endpoints:read alone, on all three; an agent holding write may use them', async () => {
    const ep = await k.create({ name: 'gh', ...HMAC })
    const read = ['inbound_endpoints:read']
    expect(refusal(await secret({ id: ep.id }, read))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await rotate({ id: ep.id }, read))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await setSecret({ id: ep.id }, 'x'.repeat(20), read))).toEqual([403, 'insufficient_scope'])
    expect(await k.storedAll(ep.id)).toHaveLength(1)
    const r = await k.call(
      { as: 'agent', scopes: ['inbound_endpoints:write'] },
      'GET',
      `${ONE}/secret${sel({ id: ep.id })}`,
    )
    expect(r.status).toBe(200)
  })

  it('without CREDENTIALS_KEY all three answer 501 before any write, whatever the endpoint', async () => {
    const ep = await keyless.create({ name: 'open', scheme: 'none' })
    const before = await NONE_IN_CONTROL(keyless)
    for (const r of [
      await secret({ id: ep.id }, undefined, keyless),
      await rotate({ id: ep.id }, undefined, keyless),
      await setSecret({ id: ep.id }, 'x'.repeat(20), undefined, keyless),
    ])
      expect(refusal(r)).toEqual([501, 'webhooks_not_configured'])
    expect(await NONE_IN_CONTROL(keyless)).toEqual(before)
  })

  it('the secret operations emit no CRM event of any type', async () => {
    const ep = await k.create({ name: 'gh', ...HMAC })
    const events = async () => (await k.crm('select type from events')).length
    const before = await events()
    await secret({ id: ep.id })
    await rotate({ id: ep.id })
    await setSecret({ id: ep.id }, 'q'.repeat(20))
    expect(await events()).toBe(before)
  })
})

describe('5. the plaintext never leaks', () => {
  it('after create, rotate, set and a scheme update it appears in no CRM row, no event, no audit row, no log line and no get or list answer, and the stored value is sealed', async () => {
    const plain: string[] = []
    const ep = await k.create({ name: 'gh', ...HMAC })
    plain.push((await k.stored(ep.id))!)
    tick(HOUR)
    plain.push((await rotate({ id: ep.id })).body.secret)
    tick(HOUR)
    const given = 'given-by-the-provider-0123456789'
    await setSecret({ id: ep.id }, given)
    plain.push(given)
    tick(HOUR)
    await k.owner('PATCH', `${ONE}${sel({ id: ep.id })}`, {
      scheme: 'standard_webhooks',
      signature_header: null,
      signature_encoding: null,
      signature_prefix: null,
    })
    plain.push((await k.stored(ep.id))!)
    k.failWrites.on = true
    const failed = await k.owner('POST', BASE, { name: 'flaky', ...HMAC })
    k.failWrites.on = false
    const reads = JSON.stringify([
      (await k.owner('GET', `${ONE}${sel({ id: ep.id })}`)).text,
      (await k.owner('GET', BASE)).text,
      failed.text,
      await k.owner('GET', '/meta/v1/schema').then((r) => r.text),
    ])
    const tables = (
      await k.crm(
        "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%'",
      )
    ).map((t) => t.name as string)
    const crm = JSON.stringify(
      await Promise.all(
        tables
          .filter((t) => !/_(fts|data|idx|content|docsize|config)$/.test(t))
          .map((t) => k.crm(`select * from "${t}"`)),
      ),
    )
    const control = JSON.stringify(await k.ctl('select * from control_audit'))
    const sealedRows = await k.ctl('select sealed from inbound_endpoint_secrets')
    const everywhere = [reads, crm, control, k.logs.join('\n')].join('\n')
    for (const p of plain) {
      expect(everywhere, 'a plaintext secret leaked').not.toContain(p)
      for (const r of sealedRows) expect(r.sealed).not.toContain(p)
    }
    expect(everywhere).not.toContain('whsec_')
    // a secret that was generated and then not stored (the control plane failed) is in no log line either: no long hex run
    expect(k.logs.length).toBeGreaterThan(0)
    expect(k.logs.join('\n')).not.toMatch(/[0-9a-f]{32,}/)
    // nor the sealed text, which only the secret table holds
    for (const r of sealedRows)
      expect([reads, crm, control, k.logs.join('\n')].join('\n')).not.toContain(r.sealed as string)
    expect(plain.length).toBe(4)
    expect(new Set(plain).size).toBe(4)
    // the stored value opens to the plaintext (this is what `stored` does)
    expect((await k.storedAll(ep.id)).sort()).toEqual([...plain].sort())
  })
})
