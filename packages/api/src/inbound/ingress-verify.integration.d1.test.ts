import { Webhook } from 'standardwebhooks'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { GH, hmacB64, hmacHex, openIngressKit, T0, type IngressKit } from '../test/ingress-kit.js'
import { ONE } from '../test/inbound-kit.js'

// [[API1096]] group 3 (D8, D5, D11; 1096.3): the four data schemes over the raw bytes, one case per scheme and outcome. A signed request that fails answers 401 `invalid_signature` and leaves no object, row or event.
let t: IngressKit
beforeAll(async () => {
  t = await openIngressKit()
})
afterAll(() => t.close())
beforeEach(() => t.reset())

const MIN = 60_000
const HOUR = 3_600_000
// whitespace and key order that a re-serialisation would change
const BODY = '{ "id" :  "evt_1",\n  "n": 1.0 , "text": "héllo" }\n'
const sec = (ms: number) => String(Math.floor(ms / 1000))
const answer = async (r: Response) => ({
  status: r.status,
  code: ((await r.json().catch(() => null)) as any)?.error?.code,
})
const untouched = async () => {
  expect(await t.keys()).toEqual([])
  expect(await t.receipts()).toEqual([])
  expect((await t.k.e.events()).filter((e: any) => e.type === 'inbound_webhook.received')).toEqual([])
}
const stripeHeader = (secret: string, at: number, body = BODY, extra: string[] = []) =>
  `t=${sec(at)},${extra.join(',')}${extra.length ? ',' : ''}v1=${hmacHex(secret, `${sec(at)}.${body}`)}`
const STRIPE = { name: 'stripe', scheme: 'hmac_timestamped', signature_header: 'Stripe-Signature' }

describe('hmac (D8)', () => {
  it('hex with a prefix: a good signature is accepted and recorded verified; flipped, absent and wrong-prefix signatures are 401', async () => {
    const { ep, secret } = await t.endpoint(GH)
    const good = { 'X-Hub-Signature-256': `sha256=${hmacHex(secret!, BODY)}` }
    const r = await t.post(ep.public_id, { body: BODY, headers: good })
    expect(r.status).toBe(202)
    expect((await t.receipts())[0]).toMatchObject({ verified: 1 })
    const wrong: Record<string, string>[] = [
      { 'X-Hub-Signature-256': `sha256=${hmacHex(secret!, BODY + ' ')}` },
      { 'X-Hub-Signature-256': `sha256=${'0'.repeat(64)}` },
      { 'X-Hub-Signature-256': hmacHex(secret!, BODY) },
      { 'X-Hub-Signature-256': `sha1=${hmacHex(secret!, BODY)}` },
      { 'X-Hub-Signature-256': 'sha256=zz' },
      {},
    ]
    for (const headers of wrong) {
      expect(
        await answer(await t.post(ep.public_id, { body: BODY, headers: { ...headers, 'x-github-delivery': 'd2' } })),
      ).toEqual({
        status: 401,
        code: 'invalid_signature',
      })
    }
    expect(await t.receipts()).toHaveLength(1)
  })

  it('hex with no prefix and base64 with and without a prefix: each good accepted, each bad 401', async () => {
    const cases = [
      { name: 'hexplain', signature_encoding: 'hex', make: hmacHex, prefix: '' },
      { name: 'b64plain', signature_encoding: 'base64', make: hmacB64, prefix: '' },
      { name: 'b64pre', signature_encoding: 'base64', signature_prefix: 'v1=', make: hmacB64, prefix: 'v1=' },
    ] as const
    for (const c of cases) {
      const { ep, secret } = await t.endpoint({
        name: c.name,
        scheme: 'hmac',
        signature_header: 'X-Sig',
        signature_encoding: c.signature_encoding,
        ...('signature_prefix' in c ? { signature_prefix: c.signature_prefix } : {}),
      })
      const ok = await t.post(ep.public_id, { body: BODY, headers: { 'x-sig': c.prefix + c.make(secret!, BODY) } })
      expect(ok.status, c.name).toBe(202)
      const bad = await t.post(ep.public_id, {
        body: BODY,
        headers: { 'x-sig': c.prefix + c.make(secret!, BODY + 'x') },
      })
      expect(await answer(bad), c.name).toEqual({ status: 401, code: 'invalid_signature' })
    }
  })

  it('the key is the secret as UTF-8 text: the secret decoded from hex or base64 does not verify', async () => {
    const { ep, secret } = await t.endpoint({
      name: 'k',
      scheme: 'hmac',
      signature_header: 'X-Sig',
      signature_encoding: 'hex',
    })
    const decoded = Buffer.from(secret!, 'hex')
    const { createHmac } = await import('node:crypto')
    const wrong = createHmac('sha256', decoded).update(BODY).digest('hex')
    expect((await t.post(ep.public_id, { body: BODY, headers: { 'x-sig': wrong } })).status).toBe(401)
    expect((await t.post(ep.public_id, { body: BODY, headers: { 'x-sig': hmacHex(secret!, BODY) } })).status).toBe(202)
  })

  it('verifies the raw bytes: a body that is not valid UTF-8 verifies when signed as received', async () => {
    const { ep, secret } = await t.endpoint({ ...GH, name: 'raw' })
    const bytes = Uint8Array.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d])
    const r = await t.post(ep.public_id, {
      body: bytes,
      contentType: 'text/plain',
      headers: { 'X-Hub-Signature-256': `sha256=${hmacHex(secret!, bytes)}` },
    })
    expect(r.status).toBe(202)
  })
})

describe('hmac_timestamped (D8)', () => {
  it('t=,v1= over "<t>.<body>": a good header is accepted; a bad one, a stale or future timestamp and a malformed header are 401', async () => {
    const { ep, secret } = await t.endpoint(STRIPE)
    const at = T0 - MIN
    const send = (headers: Record<string, string>) => t.post(ep.public_id, { body: BODY, headers })
    expect((await send({ 'Stripe-Signature': stripeHeader(secret!, at) })).status).toBe(202)
    expect((await send({ 'Stripe-Signature': stripeHeader(secret!, T0 - 4 * MIN) })).status).toBe(202)
    expect((await send({ 'Stripe-Signature': stripeHeader(secret!, T0 + 4 * MIN) })).status).toBe(202)
    const bad = [
      // the first signature character changed to a different one (the secret is random: a fixed '0' equals the real one 1 time in 16)
      stripeHeader(secret!, at).replace(/v1=(.)/, (_, c: string) => `v1=${c === '0' ? '1' : '0'}`),
      stripeHeader(secret!, T0 - 6 * MIN),
      stripeHeader(secret!, T0 + 6 * MIN),
      'garbage',
      `v1=${hmacHex(secret!, BODY)}`,
      `t=abc,v1=${hmacHex(secret!, `abc.${BODY}`)}`,
      `t=${sec(at)}`,
      '',
    ]
    for (const h of bad)
      expect(await answer(await send({ 'Stripe-Signature': h })), h).toEqual({ status: 401, code: 'invalid_signature' })
    expect(await t.receipts()).toHaveLength(3)
  })

  it('any v1 entry may match: a second entry that matches is accepted, one that matches none is not', async () => {
    const { ep, secret } = await t.endpoint(STRIPE)
    const at = T0
    const stale = `v1=${'a'.repeat(64)}`
    const header = `t=${sec(at)},${stale},v1=${hmacHex(secret!, `${sec(at)}.${BODY}`)}`
    expect((await t.post(ep.public_id, { body: BODY, headers: { 'Stripe-Signature': header } })).status).toBe(202)
    const none = `t=${sec(at)},${stale},v1=${'b'.repeat(64)}`
    expect((await t.post(ep.public_id, { body: BODY, headers: { 'Stripe-Signature': none } })).status).toBe(401)
  })
})

describe('standard_webhooks (D8), the standardwebhooks library as the oracle', () => {
  const SW = { name: 'sw', scheme: 'standard_webhooks' }
  const headersFor = (secret: string, id: string, at: number, body = BODY) => ({
    'webhook-id': id,
    'webhook-timestamp': sec(at),
    'webhook-signature': new Webhook(secret).sign(id, new Date(at), body),
  })

  it('a signature the library makes is accepted, the receipt keeps the webhook-id as its event id', async () => {
    const { ep, secret } = await t.endpoint(SW)
    const r = await t.post(ep.public_id, { body: BODY, headers: headersFor(secret!, 'msg_1', T0) })
    expect(r.status).toBe(202)
    expect((await t.receipts())[0]).toMatchObject({ verified: 1, provider_event_id: 'msg_1' })
  })

  it('a stale or future timestamp (past 5 minutes), a tampered body or id and a missing header are 401; any v1 entry may match', async () => {
    const { ep, secret } = await t.endpoint(SW)
    const send = (headers: Record<string, string>, body = BODY) => t.post(ep.public_id, { body, headers })
    expect((await send(headersFor(secret!, 'm1', T0 - 6 * MIN))).status).toBe(401)
    expect((await send(headersFor(secret!, 'm2', T0 + 6 * MIN))).status).toBe(401)
    expect((await send(headersFor(secret!, 'm3', T0), BODY + 'x')).status).toBe(401)
    expect((await send({ ...headersFor(secret!, 'm4', T0), 'webhook-id': 'm5' })).status).toBe(401)
    const { 'webhook-signature': _drop, ...partial } = headersFor(secret!, 'm6', T0)
    expect((await send(partial)).status).toBe(401)
    const h = headersFor(secret!, 'm7', T0)
    expect((await send({ ...h, 'webhook-signature': `v1,${'A'.repeat(43)}= ${h['webhook-signature']}` })).status).toBe(
      202,
    )
    // the library itself agrees with the stale judgement
    expect(() => new Webhook(secret!).verify(BODY, headersFor(secret!, 'm1', Date.now() - 6 * MIN))).toThrow()
  })
})

describe('none and the verified flag (D11)', () => {
  it('a none endpoint verifies nothing and records verified false; a signed scheme records true', async () => {
    const open = await t.endpoint({ name: 'open', scheme: 'none' })
    expect(
      (await t.post(open.ep.public_id, { body: BODY, headers: { 'x-hub-signature-256': 'sha256=nothing' } })).status,
    ).toBe(202)
    const signed = await t.endpoint(GH)
    await t.post(signed.ep.public_id, {
      body: BODY,
      headers: { 'X-Hub-Signature-256': `sha256=${hmacHex(signed.secret!, BODY)}` },
    })
    const rows = await t.receipts()
    expect(rows.map((r) => [r.endpoint, r.verified])).toEqual(
      expect.arrayContaining([
        ['open', 0],
        ['gh', 1],
      ]),
    )
    expect(rows).toHaveLength(2)
  })
})

describe('the secrets in force (D5, 1095.15, 1096.3)', () => {
  const rotate = (id: string) => t.k.owner('POST', `${ONE}/rotate-secret?id=${id}`)

  it('the previous secret verifies for 24 hours after a rotation and not after; the new one verifies throughout', async () => {
    const { ep, secret: first } = await t.endpoint(GH)
    const r = await rotate(ep.id)
    expect(r.status).toBe(200)
    const second = (await t.k.stored(ep.id))!
    expect(second).not.toBe(first)
    const send = (s: string) =>
      t.post(ep.public_id, { body: BODY, headers: { 'X-Hub-Signature-256': `sha256=${hmacHex(s, BODY)}` } })
    t.clock.now = T0 + 23 * HOUR
    expect((await send(first!)).status).toBe(202)
    expect((await send(second)).status).toBe(202)
    t.clock.now = T0 + 25 * HOUR
    expect((await send(first!)).status).toBe(401)
    expect((await send(second)).status).toBe(202)
  })

  it('a signed endpoint with no secret on record answers 401 and writes nothing', async () => {
    const open = await t.endpoint({ name: 'later', scheme: 'none' })
    await t.k.e
      .d1!.prepare(
        "update inbound_endpoints set scheme = 'hmac', signature_header = 'X-Sig', signature_encoding = 'hex' where id = ?",
      )
      .bind(open.ep.id)
      .run()
    expect(
      await answer(
        await t.post(open.ep.public_id, { body: BODY, headers: { 'x-sig': hmacHex('x'.repeat(64), BODY) } }),
      ),
    ).toEqual({
      status: 401,
      code: 'invalid_signature',
    })
    await untouched()
  })

  it('a secret the deployment cannot open (a wrong key, no key, a port that throws) answers 500 and writes nothing', async () => {
    const { ep, secret } = await t.endpoint(GH)
    const headers = { 'X-Hub-Signature-256': `sha256=${hmacHex(secret!, BODY)}` }
    const wrong = { bytes: Uint8Array.from({ length: 32 }, (_, i) => 200 - i), version: 3 }
    const throwing = { ...t.k.port, verification: () => Promise.reject(new Error('control plane down')) }
    for (const ports of [{ key: wrong }, { key: null }, { secrets: throwing }, { secrets: null }]) {
      const res = await t.post(ep.public_id, { body: BODY, headers, ports })
      expect(res.status, JSON.stringify(Object.keys(ports))).toBe(500)
    }
    await untouched()
  })

  it('a 401 writes no object, row or event, for every scheme', async () => {
    for (const body of [GH, STRIPE, { name: 'sw', scheme: 'standard_webhooks' }]) {
      const { ep } = await t.endpoint(body)
      expect((await t.post(ep.public_id, { body: BODY, headers: {} })).status).toBe(401)
    }
    await untouched()
  })
})
