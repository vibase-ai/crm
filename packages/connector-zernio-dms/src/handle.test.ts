// CHN1134 group 4: live capture through the kit (D15, D16) on the kit's fake host: the event routes to the connection of its account and is captured as a whatsapp message.
import { createFakeHost, type ConnectorHost, type ProviderEvent } from '@vibase/connector'
import { afterEach, describe, expect, it, vi } from 'vitest'
import zernio from './index.js'
import { createFakeZernio, type FakeZernio } from './fake-zernio.js'
import { ingress } from './ingress.js'
import {
  ACCOUNT_ID,
  API_KEY,
  conversation,
  deliver,
  envelope,
  message,
  OTHER_NUMBER,
  OWN_NUMBER,
  WEBHOOK_SECRET,
} from './fixtures.js'

let fake: FakeZernio | undefined
afterEach(() => {
  fake?.restore()
  fake = undefined
  vi.restoreAllMocks()
})

const SETTINGS = { api_key: API_KEY, webhook_secret: WEBHOOK_SECRET }
const host = (
  connections = [{ id: 'c1', account_id: ACCOUNT_ID, capabilities: ['capture', 'send'] as const, address: OWN_NUMBER }],
) =>
  createFakeHost({
    connections: connections.map((c) => ({ ...c, capabilities: [...c.capabilities] })),
    settings: SETTINGS,
    channels: ['whatsapp'],
  })
/** What the kit does with a delivery: ingress, the claim, then handle. */
async function viaIngress(body: unknown, h: ConnectorHost) {
  const answer = await ingress(await deliver(JSON.stringify(body)), SETTINGS)
  const events = (answer as { events: ProviderEvent[] }).events
  for (const e of events) await zernio.handle!(e, h)
  return events
}

describe('CHN213 D15, D16 live capture', () => {
  it('a message.received event is captured on the connection of its account, as a whatsapp message', async () => {
    const h = host()
    await viaIngress(envelope(), h)
    expect(h.recorded.captures).toHaveLength(1)
    const { connection_id, messages } = h.recorded.captures[0]!
    expect(connection_id).toBe('c1')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      channel: 'whatsapp',
      provider_message_id: message().id,
      sent_by_connection: false,
    })
    expect(messages[0]!.participants[0]).toMatchObject({ value: OTHER_NUMBER, role: 'from' })
  })
  it('a message.sent event is captured as sent by the connection', async () => {
    const h = host()
    await viaIngress(
      envelope({
        type: 'message.sent',
        object: message({ direction: 'outgoing', senderPhoneNumber: undefined, senderId: ACCOUNT_ID }),
      }),
      h,
    )
    expect(h.recorded.captures[0]!.messages[0]).toMatchObject({ sent_by_connection: true })
  })
  it('an event of an account with no connection captures nothing', async () => {
    const h = host()
    await viaIngress(envelope({ object: message({ accountId: 'another-account' }) }), h)
    expect(h.recorded.captures).toEqual([])
  })
  it('an inactive connection and a connection without capture capture nothing', async () => {
    const inactive = createFakeHost({
      connections: [
        { id: 'c1', account_id: ACCOUNT_ID, capabilities: ['capture'], address: OWN_NUMBER, status: 'reauth_required' },
      ],
      settings: SETTINGS,
      channels: ['whatsapp'],
    })
    await viaIngress(envelope(), inactive)
    expect(inactive.recorded.captures).toEqual([])
    const sendOnly = createFakeHost({
      connections: [{ id: 'c1', account_id: ACCOUNT_ID, capabilities: ['send'], address: OWN_NUMBER }],
      settings: SETTINGS,
      channels: ['whatsapp'],
    })
    await viaIngress(envelope(), sendOnly)
    expect(sendOnly.recorded.captures).toEqual([])
  })
  it('routes among several connections of the connector by account id', async () => {
    const h = createFakeHost({
      connections: [
        { id: 'c1', account_id: 'first', capabilities: ['capture'], address: '+14155550111' },
        { id: 'c2', account_id: ACCOUNT_ID, capabilities: ['capture'], address: OWN_NUMBER },
      ],
      settings: SETTINGS,
      channels: ['whatsapp'],
    })
    await viaIngress(envelope(), h)
    expect(h.recorded.captures.map((c) => c.connection_id)).toEqual(['c2'])
  })
  it('an attachment is fetched with the key (a relative Zernio URL) and passed as bytes; a link on another host is fetched without it', async () => {
    fake = createFakeZernio({
      media: {
        '/api/v1/whatsapp/media/m1': [200, 'JPEGDATA', 'image/jpeg; charset=x'],
        'https://cdn.example.test/a.pdf': [200, 'PDFDATA', 'application/pdf'],
      },
    })
    fake.install()
    const h = host()
    const object = message({
      attachments: [
        { type: 'image', url: '/api/v1/whatsapp/media/m1', mimeType: 'image/jpeg' },
        { type: 'file', url: 'https://cdn.example.test/a.pdf', name: 'a.pdf' },
      ],
    })
    await viaIngress(envelope({ object }), h)
    const [image, pdf] = h.recorded.captures[0]!.messages[0]!.attachments
    expect(new TextDecoder().decode(image!.bytes)).toBe('JPEGDATA')
    expect(image!.mime_type).toBe('image/jpeg')
    expect(new TextDecoder().decode(pdf!.bytes)).toBe('PDFDATA')
    expect(pdf).toMatchObject({ mime_type: 'application/pdf', name: 'a.pdf' })
    const [first, second] = fake.requests
    expect(first!.url).toBe('https://api.zernio.com/api/v1/whatsapp/media/m1')
    expect(first!.authorization).toBe(`Bearer ${API_KEY}`)
    expect(second!.authorization).toBeNull()
  })
  it('an attachment Zernio refuses for good is left out; one that failed in transit fails the delivery, so Zernio retries it', async () => {
    fake = createFakeZernio({
      media: {
        '/api/v1/whatsapp/media/gone': [400, '', 'text/plain'],
        '/api/v1/whatsapp/media/later': [503, '', 'text/plain'],
      },
    })
    fake.install()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const h = host()
    await viaIngress(
      envelope({
        object: message({
          attachments: [{ type: 'image', url: '/api/v1/whatsapp/media/gone', mimeType: 'image/jpeg' }],
        }),
      }),
      h,
    )
    expect(h.recorded.captures[0]!.messages[0]!.attachments).toEqual([])
    const h2 = host()
    await expect(
      viaIngress(
        envelope({
          object: message({ id: 'wamid.2', attachments: [{ type: 'image', url: '/api/v1/whatsapp/media/later' }] }),
        }),
        h2,
      ),
    ).rejects.toThrow('attachment_fetch_failed')
    expect(h2.recorded.captures).toEqual([])
  })
  it('a skipped message with an attachment makes no media request (1134.15)', async () => {
    fake = createFakeZernio({ media: { '/api/v1/whatsapp/media/m1': [200, 'X', 'image/jpeg'] } })
    fake.install()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const h = host()
    await viaIngress(
      envelope({
        object: message({ attachments: [{ type: 'image', url: '/api/v1/whatsapp/media/m1' }] }),
        conversation: conversation({ participantId: '12@g.us', platformConversationId: '12@g.us' }),
      }),
      h,
    )
    expect(h.recorded.captures).toEqual([])
    expect(fake.requests).toEqual([])
  })
  it('an attachment slower than the 3-second deadline is left out, counted in a log line, and the message is still captured (1134.15)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      fake = createFakeZernio({
        media: {
          '/api/v1/whatsapp/media/fast': [200, 'FAST', 'image/jpeg'],
          '/api/v1/whatsapp/media/slow': [200, 'SLOW', 'image/jpeg', 10_000],
        },
      })
      fake.install()
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const h = host()
      const object = message({
        attachments: [
          { type: 'image', url: '/api/v1/whatsapp/media/fast' },
          { type: 'image', url: '/api/v1/whatsapp/media/slow' },
        ],
      })
      const done = viaIngress(envelope({ object }), h)
      // Ingress verifies on the real event loop; the clock moves a second at a time until the delivery is done.
      let finished = false
      void done.then(() => {
        finished = true
      })
      for (let i = 0; i < 40 && !finished; i++) {
        await new Promise((r) => setImmediate(r))
        await vi.advanceTimersByTimeAsync(1000)
      }
      await done
      const [kept] = h.recorded.captures[0]!.messages[0]!.attachments
      expect(h.recorded.captures[0]!.messages[0]!.attachments).toHaveLength(1)
      expect(new TextDecoder().decode(kept!.bytes)).toBe('FAST')
      expect(log.mock.calls.map((c) => c[0])).toEqual([
        '[zernio-dms] 1 attachment(s) were not fetched in time or were refused and were left out',
      ])
    } finally {
      vi.useRealTimers()
    }
  })
  it('the same delivery twice captures once: both calls carry the one wamid, which the host answers as existing the second time', async () => {
    const h = host()
    await viaIngress(envelope(), h)
    await viaIngress(envelope(), h)
    const ids = h.recorded.captures.map((c) => c.messages[0]!.provider_message_id)
    expect(ids).toEqual([message().id, message().id])
    const again = await h.capture('c1', h.recorded.captures[0]!.messages)
    expect(again).toEqual({ captured: 0, existing: 1, skipped: 0 })
  })
  it('a skipped message (no number, a group) is logged by reason and captures nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const h = host()
    await viaIngress(
      envelope({
        object: message({ senderPhoneNumber: undefined, senderId: 'US.1' }),
        conversation: conversation({ participantId: 'US.1', platformConversationId: 'US.1' }),
      }),
      h,
    )
    await viaIngress(
      envelope({ conversation: conversation({ participantId: '12@g.us', platformConversationId: '12@g.us' }) }),
      h,
    )
    expect(h.recorded.captures).toEqual([])
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      '[zernio-dms] skipped 1 message: no_phone_number',
      '[zernio-dms] skipped 1 message: group',
    ])
  })
  it('a message the webhook cut to its ids is read back from the conversation', async () => {
    fake = createFakeZernio({ conversations: { [message().conversationId]: [message({ id: 'other' }), message()] } })
    fake.install()
    const h = host()
    const cut = {
      id: message().id,
      type: 'message',
      conversationId: message().conversationId,
      accountId: ACCOUNT_ID,
      platform: 'whatsapp',
    }
    await viaIngress(envelope({ object: cut, extra: { dataTruncated: true } }), h)
    expect(h.recorded.captures[0]!.messages[0]).toMatchObject({
      provider_message_id: message().id,
      text: message().message,
    })
  })
  it('the key never reaches a captured message or a log line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const h = host()
    await viaIngress(envelope(), h)
    expect(JSON.stringify(h.recorded)).not.toContain(API_KEY)
    expect(JSON.stringify(log.mock.calls)).not.toContain(API_KEY)
  })
})
