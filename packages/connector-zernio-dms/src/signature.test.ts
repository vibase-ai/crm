// CHN1134 group 2: the ingress signature (D15). Standard Webhooks' published test vector, a multi-signature header, every refusal, and the stale-timestamp absence mutation.
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ingress } from './ingress.js'
import { deliver, envelope, message, WEBHOOK_SECRET } from './fixtures.js'
import { keyOf, verifyStandardWebhook } from './signature.js'

const SETTINGS = { webhook_secret: WEBHOOK_SECRET, api_key: 'unused' }
const body = JSON.stringify(envelope())
const refusedWith = async (req: Request, settings: Record<string, string> = SETTINGS) => {
  const answer = await ingress(req, settings)
  expect(answer).toMatchObject({ refused: { status: 401, code: 'invalid_signature' } })
  expect('events' in answer).toBe(false)
}

describe('CHN213 D15 the signature', () => {
  it("verifies Standard Webhooks' published test vector (secret, id, timestamp, payload and signature from the specification)", async () => {
    const payload = '{"test": 2432232314}'
    const args = {
      id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
      timestamp: '1614265330',
      body: new TextEncoder().encode(payload),
      secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
      nowSeconds: 1614265330 + 10,
    }
    expect(
      await verifyStandardWebhook({ ...args, signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' }),
    ).toEqual({ ok: true })
    expect(
      await verifyStandardWebhook({ ...args, signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OA=' }),
    ).toEqual({
      ok: false,
      reason: 'mismatch',
    })
  })
  it('agrees with node:crypto over the same bytes, so the helper and the specification compute one thing', async () => {
    const id = 'msg_a'
    const ts = Math.floor(Date.now() / 1000)
    const req = await deliver(body, { id, timestamp: ts })
    const mine = createHmac('sha256', Buffer.from(WEBHOOK_SECRET.slice(6), 'base64'))
      .update(`${id}.${ts}.${body}`)
      .digest('base64')
    expect(req.headers.get('webhook-signature')).toBe(`v1,${mine}`)
    expect(keyOf(WEBHOOK_SECRET)).toEqual(new Uint8Array(Buffer.from(WEBHOOK_SECRET.slice(6), 'base64')))
  })
  it('a multi-signature header with one good v1 entry verifies', async () => {
    const good = (await deliver(body)).headers.get('webhook-signature')!
    const req = await deliver(body, {
      signature: `v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= v2,whatever ${good}`,
    })
    const answer = await ingress(req, SETTINGS)
    expect('events' in answer && answer.events).toHaveLength(1)
  })
  it('a timestamp more than five minutes old, or ahead, is refused with no event', async () => {
    const now = Math.floor(Date.now() / 1000)
    await refusedWith(await deliver(body, { timestamp: now - 301 }))
    await refusedWith(await deliver(body, { timestamp: now + 301 }))
    const edge = await ingress(await deliver(body, { timestamp: now - 290 }), SETTINGS)
    expect('events' in edge).toBe(true)
  })
  it('a tampered body, another secret and a missing header are refused', async () => {
    const req = await deliver(body)
    await refusedWith(new Request(req.url, { method: 'POST', headers: req.headers, body: `${body} ` }))
    await refusedWith(await deliver(body, { secret: 'whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' }))
    for (const h of ['webhook-id', 'webhook-timestamp', 'webhook-signature'])
      await refusedWith(await deliver(body, { omit: [h] }))
  })
  it('no webhook_secret setting refuses every delivery', async () => {
    await refusedWith(await deliver(body), { api_key: 'k' })
  })
  it('a verified delivery becomes one event of the five fields, with the conversation and metadata beside them', async () => {
    const answer = await ingress(
      await deliver(JSON.stringify(envelope({ metadata: { quotedMessageId: 'wamid.QUOTED' } }))),
      SETTINGS,
    )
    const { events } = answer as { events: Array<Record<string, unknown>> }
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'message.received',
      platform: 'whatsapp',
      account_id: message().accountId,
      conversation_id: message().conversationId,
      message: { id: message().id },
      metadata: { quotedMessageId: 'wamid.QUOTED' },
      truncated: false,
    })
  })
  it('message.sent is an event too; any other type is accepted and ignored', async () => {
    const sent = await ingress(await deliver(JSON.stringify(envelope({ type: 'message.sent' }))), SETTINGS)
    expect((sent as { events: unknown[] }).events).toHaveLength(1)
    for (const type of ['message.delivered', 'conversation.started', 'webhook.test']) {
      const ignored = await ingress(await deliver(JSON.stringify(envelope({ type }))), SETTINGS)
      expect(ignored).toEqual({ events: [] })
    }
  })
})
