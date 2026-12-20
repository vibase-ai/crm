import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { receiptHeadersKey } from './receipt-keys.js'
import { hmacB64, openIngressKit, type IngressKit } from '../test/ingress-kit.js'
import { ONE } from '../test/inbound-kit.js'
import { presetConnector, sign } from '../test/preset-connectors.js'

// [[API1093]] group 5 (D33, D15; 1093.6): the callback at the door of `/in/<public_id>` for an endpoint of scheme integration, on the real app and D1, as the Worker's ingress runs it.
const preset = presetConnector()
let t: IngressKit
beforeAll(async () => {
  t = await openIngressKit({ connectors: [preset.connector] })
})
afterAll(() => t.close())
beforeEach(async () => {
  await t.reset()
  preset.controls.verify = 'ok'
  preset.controls.calls.length = 0
})
const BODY = '{ "eventId": "evt_1",  "n": 1.0 }\n'
const SIG = 'x-acme-sig'
const answer = async (r: Response) => ({
  status: r.status,
  code: ((await r.json().catch(() => null)) as any)?.error?.code,
})
const untouched = async () => {
  expect(await t.keys()).toEqual([])
  expect(await t.receipts()).toEqual([])
  expect((await t.k.e.events()).filter((e: any) => e.type === 'inbound_webhook.received')).toEqual([])
}
const callbackEndpoint = async (name = 'strict', integration = 'acme-strict') => t.endpoint({ name, integration })

describe('the callback verifies (D33)', () => {
  it('true: 202, a receipt recorded verified, the callback given the raw bytes, the headers as received and the secret', async () => {
    const { ep, secret } = await callbackEndpoint()
    expect(ep.scheme).toBe('integration')
    const r = await t.post(ep.public_id, {
      body: BODY,
      headers: { [SIG]: sign(secret!, BODY), authorization: 'Bearer abc', cookie: 'a=b', 'x-other': 'yes' },
    })
    expect(r.status).toBe(202)
    const [row] = await t.receipts()
    expect(row).toMatchObject({ verified: 1, endpoint_id: ep.id })
    expect(preset.controls.calls).toHaveLength(1)
    const call = preset.controls.calls[0]!
    expect(call).toMatchObject({ kind: 'verify', integration: 'acme-strict', body: BODY, secrets: [secret] })
    // headers as received (1093.6): authorization and cookie are given to trusted connector code ...
    expect(call.headers).toMatchObject({ authorization: 'Bearer abc', cookie: 'a=b', 'x-other': 'yes' })
    // ... and are still dropped from the stored headers (D11)
    const stored = JSON.parse(
      await new Response((await t.objects.get(receiptHeadersKey(row!.storage_key)))!.body).text(),
    )
    expect(stored).toMatchObject({ 'x-other': 'yes' })
    expect(Object.keys(stored)).not.toContain('authorization')
    expect(Object.keys(stored)).not.toContain('cookie')
  })

  it('a wrong signature the callback finds is 401 and writes nothing', async () => {
    const { ep } = await callbackEndpoint()
    const r = await t.post(ep.public_id, { body: BODY, headers: { [SIG]: sign('not-the-secret', BODY) } })
    expect(await answer(r)).toEqual({ status: 401, code: 'invalid_signature' })
    expect(preset.controls.calls).toHaveLength(1)
    await untouched()
  })

  it('false, a throw and a hang are each 401 invalid_signature, write nothing, and log the connector and the integration without body, secret or error text', async () => {
    const { ep, secret } = await callbackEndpoint()
    for (const mode of ['false', 'throw', 'hang'] as const) {
      t.lines.length = 0
      preset.controls.verify = mode
      const started = Date.now()
      const r = await t.post(ep.public_id, { body: BODY, headers: { [SIG]: sign(secret!, BODY) } })
      const took = Date.now() - started
      expect(await answer(r), mode).toEqual({ status: 401, code: 'invalid_signature' })
      if (mode === 'hang') {
        expect(took).toBeGreaterThanOrEqual(900)
        expect(took).toBeLessThan(2500)
      }
      const line = t.lines.find((l) => l.includes('401'))!
      expect(line, mode).toContain('[inbound:strict]')
      expect(line).toContain('acme-forms')
      expect(line).toContain('acme-strict')
      for (const secretish of [secret!, 'evt_1', 'secret-in-a-message'])
        expect(t.lines.join('\n')).not.toContain(secretish)
      await untouched()
    }
  })

  it('a callback that answers after its second does not change the answer or write anything', async () => {
    const { ep, secret } = await callbackEndpoint()
    preset.controls.verify = 'late_true'
    const r = await t.post(ep.public_id, { body: BODY, headers: { [SIG]: sign(secret!, BODY) } })
    expect(await answer(r)).toEqual({ status: 401, code: 'invalid_signature' })
    await preset.controls.lateDone
    await new Promise((resolve) => setTimeout(resolve, 50))
    await untouched()
  })

  it('the previous secret is passed within its 24 hours and not after', async () => {
    const { ep, secret: first } = await callbackEndpoint()
    const rotated = await t.k.owner('POST', `${ONE}/rotate-secret?id=${ep.id}`)
    expect(rotated.status).toBe(200)
    const second = rotated.body.secret as string
    const withOld = await t.post(ep.public_id, { body: BODY, headers: { [SIG]: sign(first!, BODY) } })
    expect(withOld.status).toBe(202)
    expect(preset.controls.calls.at(-1)!.secrets).toEqual([second, first])
    t.clock.now += 24 * 3_600_000 + 1000
    const late = await t.post(ep.public_id, { body: BODY, headers: { [SIG]: sign(first!, BODY) } })
    expect(await answer(late)).toEqual({ status: 401, code: 'invalid_signature' })
    expect(preset.controls.calls.at(-1)!.secrets).toEqual([second])
    t.clock.now += 1
    const current = await t.post(ep.public_id, { body: BODY, headers: { [SIG]: sign(second, BODY) } })
    expect(current.status).toBe(202)
  })

  it('an endpoint with no secret on record is 401 and the callback is never called', async () => {
    const { ep } = await callbackEndpoint()
    await t.k.ctl('delete from inbound_endpoint_secrets where endpoint_id = ?', ep.id)
    const r = await t.post(ep.public_id, { body: BODY, headers: { [SIG]: 'whatever' } })
    expect(await answer(r)).toEqual({ status: 401, code: 'invalid_signature' })
    expect(preset.controls.calls).toEqual([])
  })
})

describe('where the callback sits in the order of checks (1096.12)', () => {
  it('a media type that is not accepted (415) and a body over its cap (413) are answered before any connector code runs', async () => {
    const { ep, secret } = await callbackEndpoint()
    const wrongType = await t.post(ep.public_id, {
      body: BODY,
      contentType: 'application/pdf',
      headers: { [SIG]: sign(secret!, BODY) },
    })
    expect(wrongType.status).toBe(415)
    const declared = await t.post(ep.public_id, {
      body: BODY,
      headers: { 'content-length': String(2 * 1024 * 1024), [SIG]: 'x' },
    })
    expect(declared.status).toBe(413)
    const big = new Uint8Array(1024 * 1024 + 1)
    const streamed = await t.post(ep.public_id, { body: big, stream: true, headers: { [SIG]: 'x' } })
    expect(streamed.status).toBe(413)
    expect(preset.controls.calls).toEqual([])
    await untouched()
  })

  it('the callback runs before the JSON parse: a signed body that is not JSON reaches it and is then 400', async () => {
    const { ep, secret } = await callbackEndpoint()
    const bad = '{ not json'
    const r = await t.post(ep.public_id, { body: bad, headers: { [SIG]: sign(secret!, bad) } })
    expect(await answer(r)).toEqual({ status: 400, code: 'invalid_body' })
    expect(preset.controls.calls).toHaveLength(1)
    expect(preset.controls.calls[0]!.body).toBe(bad)
  })

  it('an unsigned body that is not JSON and a bad signature is 401, not 400 (verification first)', async () => {
    const { ep } = await callbackEndpoint()
    const r = await t.post(ep.public_id, { body: '{ not json', headers: { [SIG]: 'nope' } })
    expect(await answer(r)).toEqual({ status: 401, code: 'invalid_signature' })
  })
})

describe('an integration whose connector is not installed (D33, 1096.2)', () => {
  it('a callback endpoint answers 503 integration_unavailable, logged by integration name, and writes nothing', async () => {
    const { ep, secret } = await callbackEndpoint()
    for (const connectors of [[], undefined]) {
      t.lines.length = 0
      const r = await t.post(ep.public_id, {
        body: BODY,
        headers: { [SIG]: sign(secret!, BODY) },
        ports: { connectors: connectors as never },
      })
      expect(await answer(r)).toEqual({ status: 503, code: 'integration_unavailable' })
      expect(t.lines.join('\n')).toContain('503 integration_unavailable')
      expect(t.lines.join('\n')).toContain('acme-strict')
    }
    expect(preset.controls.calls).toEqual([])
    await untouched()
  })

  it('503 is answered before the media type: an unsupported type on a missing integration is still 503', async () => {
    const { ep } = await callbackEndpoint()
    const r = await t.post(ep.public_id, { body: BODY, contentType: 'application/pdf', ports: { connectors: [] } })
    expect(r.status).toBe(503)
  })

  it('an endpoint expanded from a data preset keeps verifying after its connector is removed', async () => {
    const { ep, secret } = await t.endpoint({ name: 'data', integration: 'acme-data' })
    expect(ep.scheme).toBe('hmac')
    const headers = { 'x-acme-sig': hmacB64(secret!, BODY), 'x-acme-id': 'a-1' }
    const gone = await t.post(ep.public_id, { body: BODY, headers, ports: { connectors: [] } })
    expect(gone.status).toBe(202)
    expect((await t.receipts())[0]).toMatchObject({ verified: 1, provider_event_id: 'a-1' })
    const bad = await t.post(ep.public_id, {
      body: BODY,
      headers: { 'x-acme-sig': hmacB64('wrong-secret-xx', BODY), 'x-acme-id': 'a-2' },
      ports: { connectors: [] },
    })
    expect(await answer(bad)).toEqual({ status: 401, code: 'invalid_signature' })
    expect(preset.controls.calls).toEqual([])
  })
})

describe('an unsigned integration endpoint (scheme none beside its name)', () => {
  it('runs no callback, records verified false and dedupes on the preset event id, also with the connector gone', async () => {
    const { ep } = await t.endpoint({ name: 'open', integration: 'acme-cb', signed: false })
    expect(ep).toMatchObject({ scheme: 'none', integration: 'acme-cb' })
    const first = await t.post(ep.public_id, { body: BODY })
    expect(first.status).toBe(202)
    expect((await t.receipts())[0]).toMatchObject({ verified: 0, provider_event_id: 'evt_1' })
    const again = await t.post(ep.public_id, { body: BODY, ports: { connectors: [] } })
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ duplicate: true })
    expect(await t.receipts()).toHaveLength(1)
    expect(preset.controls.calls).toEqual([])
  })
})
