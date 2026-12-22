// CHN1134 groups 5 and 6: `send` outcomes (D17, a matrix) and `reconcile`, which never answers not_found.
import { createFakeHost, type SendInput } from '@vibase/connector'
import { afterEach, describe, expect, it, vi } from 'vitest'
import zernio from './index.js'
import { createFakeZernio, type FakeZernio } from './fake-zernio.js'
import {
  ACCOUNT_ID,
  API_KEY,
  CONVERSATION_ID,
  OTHER_NUMBER,
  OWN_NUMBER,
  WEBHOOK_SECRET,
  deliver,
  envelope,
  message,
  outgoing,
} from './fixtures.js'

let fake: FakeZernio | undefined
afterEach(() => {
  fake?.restore()
  fake = undefined
  vi.restoreAllMocks()
})

/** A UUIDv7 made at `at`: the rail's execution id, whose creation instant `reconcile` reads from `client_ref`. */
const clientRef = (at: number): string =>
  `${at
    .toString(16)
    .padStart(12, '0')
    .replace(/^(.{8})(.{4})$/, '$1-$2')}-7abc-8def-0123456789ab@vibase.invalid`
const REF = clientRef(Date.parse('2026-12-01T09:04:00.000Z'))

const input = (over: Partial<SendInput['post']> = {}, ref = REF): SendInput => ({
  connection_id: 'c1',
  channel: 'whatsapp',
  client_ref: ref,
  post: {
    from: OWN_NUMBER,
    to: [OTHER_NUMBER],
    cc: [],
    bcc: [],
    subject: '',
    text: 'Yes, we have room at 7pm.',
    client_ref: ref,
    provider_thread_id: CONVERSATION_ID,
    provider_anchor_id: message().id,
    ...over,
  },
})
const host = (settings: Record<string, string> = { api_key: API_KEY, webhook_secret: 'whsec_x' }) =>
  createFakeHost({
    connections: [{ id: 'c1', account_id: ACCOUNT_ID, capabilities: ['capture', 'send'], address: OWN_NUMBER }],
    settings,
    channels: ['whatsapp'],
  })
const run = async (
  sends: NonNullable<Parameters<typeof createFakeZernio>[0]>['sends'],
  h = host(),
  over: Partial<SendInput['post']> = {},
) => {
  fake = createFakeZernio({ sends })
  fake.install()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  return { out: await zernio.send!(input(over), h), h }
}
const err = (status: number, code: string, headers: Record<string, string> = {}) => ({
  status,
  body: { error: { code, type: 'x', message: `secret ${API_KEY} echoed`, retryable: false } },
  headers,
})

describe('CHN213 D17 send', () => {
  it('a 200 is sent with the messageId, and the sent copy is captured at once as outgoing with the wamid', async () => {
    const { out, h } = await run([{ status: 200, body: { conversationId: CONVERSATION_ID, messageId: 'wamid.SENT1' } }])
    expect(out).toEqual({
      kind: 'sent',
      result: { provider_message_id: 'wamid.SENT1', conversation_id: CONVERSATION_ID },
    })
    expect(h.recorded.captures).toHaveLength(1)
    expect(h.recorded.captures[0]!.messages[0]).toMatchObject({
      channel: 'whatsapp',
      provider_message_id: 'wamid.SENT1',
      external_id: 'wamid.SENT1',
      provider_thread_id: CONVERSATION_ID,
      sent_by_connection: true,
      text: 'Yes, we have room at 7pm.',
      participants: [
        { kind: 'phone', value: OWN_NUMBER, role: 'from' },
        { kind: 'phone', value: OTHER_NUMBER, role: 'to' },
      ],
    })
  })
  it('a message.sent webhook for the sent message captures nothing new (the same wamid)', async () => {
    const { h } = await run([{ status: 200, body: { conversationId: CONVERSATION_ID, messageId: 'wamid.SENT1' } }])
    const echo = await zernio.provider.ingress!(
      await deliver(JSON.stringify(envelope({ type: 'message.sent', object: outgoing({ id: 'wamid.SENT1' }) }))),
      { webhook_secret: WEBHOOK_SECRET },
    )
    for (const e of (echo as { events: never[] }).events) await zernio.handle!(e, h)
    const [first, second] = h.recorded.captures.map((c) => c.messages[0]!.provider_message_id)
    expect(first).toBe(second)
    expect(await h.capture('c1', h.recorded.captures[1]!.messages)).toMatchObject({ captured: 0, existing: 1 })
  })
  it('the request is POST /v2/messages with conversationId, the text, the bearer key and the client_ref as Idempotency-Key', async () => {
    await run([{ status: 200, body: { conversationId: CONVERSATION_ID, messageId: 'wamid.S' } }])
    const [req] = fake!.sends()
    expect(req!.url).toBe('https://api.zernio.com/v2/messages')
    expect(req!.json).toEqual({ conversationId: CONVERSATION_ID, message: 'Yes, we have room at 7pm.' })
    expect(req!.authorization).toBe(`Bearer ${API_KEY}`)
    expect(req!.idempotencyKey).toBe(REF)
  })
  it.each([
    ['template_required', 400],
    ['recipient_opted_out', 409],
    ['whatsapp_account_restricted', 409],
  ])('%s is not_sent provider_rejected with Zernio’s code in the message', async (code, status) => {
    const { out, h } = await run([err(status, code)])
    expect(out).toMatchObject({ kind: 'not_sent', code: 'provider_rejected' })
    expect((out as { message: string }).message).toContain(code)
    expect(h.recorded.captures).toEqual([])
  })
  it('a 402 is provider_rejected naming billing', async () => {
    const { out } = await run([err(402, 'payment_required')])
    expect(out).toEqual({ kind: 'not_sent', code: 'provider_rejected', message: 'Zernio needs billing to send' })
  })
  it('a 401 is reauth_required', async () => {
    expect((await run([err(401, 'invalid_credentials')])).out).toMatchObject({
      kind: 'not_sent',
      code: 'reauth_required',
    })
  })
  it('a 429 and a 503 are retryable with Retry-After in milliseconds', async () => {
    expect((await run([err(429, 'rate_limited', { 'retry-after': '12' })])).out).toMatchObject({
      kind: 'not_sent',
      code: 'retryable',
      retryAfterMs: 12_000,
    })
    expect((await run([err(503, 'temporarily_unavailable', { 'retry-after': '3' })])).out).toMatchObject({
      kind: 'not_sent',
      code: 'retryable',
      retryAfterMs: 3000,
    })
    const none = (await run([err(429, 'rate_limited')])).out
    expect(none).toMatchObject({ kind: 'not_sent', code: 'retryable' })
    expect('retryAfterMs' in none).toBe(false)
  })
  it('another 5xx, a timeout and no answer are unknown, because the message may have gone', async () => {
    expect((await run([err(502, 'platform_api_error')])).out).toMatchObject({ kind: 'unknown' })
    expect((await run([err(500, 'internal_error')])).out).toMatchObject({ kind: 'unknown' })
    expect((await run([err(408, 'request_timeout')])).out).toMatchObject({ kind: 'unknown' })
    expect((await run(['network'])).out).toMatchObject({ kind: 'unknown' })
    fake!.restore()
    globalThis.fetch = (async () => {
      throw new DOMException('timed out', 'TimeoutError')
    }) as typeof fetch
    expect(await zernio.send!(input(), host())).toMatchObject({ kind: 'unknown' })
  })
  it('an idempotency conflict is unknown, and any other refusal is provider_rejected', async () => {
    expect((await run([err(409, 'idempotency_conflict')])).out).toMatchObject({ kind: 'unknown' })
    expect((await run([err(404, 'conversation_not_found')])).out).toMatchObject({
      kind: 'not_sent',
      code: 'provider_rejected',
    })
  })
  it('a missing key is reauth_required with no call; a reply with no conversation is provider_rejected', async () => {
    const { out } = await run([{ status: 200, body: {} }], host({}))
    expect(out).toMatchObject({ kind: 'not_sent', code: 'reauth_required' })
    expect(fake!.requests).toEqual([])
    expect((await run([{ status: 200, body: {} }], host(), { provider_thread_id: null })).out).toMatchObject({
      kind: 'not_sent',
      code: 'provider_rejected',
    })
  })
  it('no outcome holds the key, even when Zernio echoes it in its own message', async () => {
    const outcomes = [
      (await run([err(400, 'template_required')])).out,
      (await run([err(401, 'invalid_credentials')])).out,
      (await run([err(402, 'payment_required')])).out,
      (await run([err(429, 'rate_limited')])).out,
      (await run([err(502, 'platform_api_error')])).out,
      (await run([{ status: 200, body: { messageId: 'wamid.X' } }])).out,
    ]
    for (const o of outcomes) expect(JSON.stringify(o)).not.toContain(API_KEY)
  })
  it('a sent copy that cannot be captured does not undo the send', async () => {
    const h = host()
    h.capture = async () => {
      throw new Error('boom')
    }
    expect((await run([{ status: 200, body: { messageId: 'wamid.OK' } }], h)).out).toMatchObject({ kind: 'sent' })
  })
})

describe('CHN213 D17 reconcile', () => {
  const list = (...m: unknown[]) => ({ conversations: { [CONVERSATION_ID]: m } })
  const reconcile = async (
    opts: Parameters<typeof createFakeZernio>[0],
    ref = REF,
    over: Partial<SendInput['post']> = {},
  ) => {
    fake = createFakeZernio(opts)
    fake.install()
    return zernio.reconcile!(input(over, ref), host())
  }
  it('an outgoing message with the same text at or after the attempt is found', async () => {
    const out = await reconcile(list(outgoing({ id: 'wamid.FOUND', sentAt: '2026-12-01T09:05:00.000Z' })))
    expect(out).toEqual({
      kind: 'found',
      result: { provider_message_id: 'wamid.FOUND', conversation_id: CONVERSATION_ID },
    })
    expect(fake!.requests[0]!.url).toContain(`/v2/conversations/${CONVERSATION_ID}/messages`)
  })
  it('an empty list, only older or other-text messages, an incoming echo of the text and a list error are unknown', async () => {
    expect(await reconcile(list())).toEqual({ kind: 'unknown' })
    expect(await reconcile(list(outgoing({ sentAt: '2026-12-01T09:03:59.000Z' })))).toEqual({ kind: 'unknown' })
    expect(await reconcile(list(outgoing({ message: 'Something else', sentAt: '2026-12-01T09:05:00.000Z' })))).toEqual({
      kind: 'unknown',
    })
    expect(
      await reconcile(list(message({ message: 'Yes, we have room at 7pm.', sentAt: '2026-12-01T09:05:00.000Z' }))),
    ).toEqual({ kind: 'unknown' })
    expect(await reconcile({ ...list(), listStatus: 500 })).toEqual({ kind: 'unknown' })
  })
  it('a client_ref that is not an execution id, no key and a network failure are unknown too, and never not_found', async () => {
    expect(await reconcile(list(outgoing()), 'not-a-uuid@vibase.invalid')).toEqual({ kind: 'unknown' })
    fake = createFakeZernio(list(outgoing()))
    fake.install()
    expect(await zernio.reconcile!(input(), host({}))).toEqual({ kind: 'unknown' })
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    expect(await zernio.reconcile!(input(), host())).toEqual({ kind: 'unknown' })
  })
})
