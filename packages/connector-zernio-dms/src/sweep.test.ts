// CHN1126 group 6 (D19, 1126.5): the sweep's 48-hour window.
import { afterEach, describe, expect, it } from 'vitest'
import { createFakeZernio, type FakeZernio } from './fake-zernio.js'
import { ACCOUNT_ID } from './fixtures.js'
import { conv, messagesOf, msg } from './history.js'
import { PAGE_BUDGET, TERMINAL_STEPS } from './step.js'
import { makeHost, NOW, sweep } from './workflow-kit.js'

let fake: FakeZernio | undefined
afterEach(() => {
  fake?.restore()
  fake = undefined
})
const zernio = (options: Parameters<typeof createFakeZernio>[0]) => {
  fake = createFakeZernio(options)
  fake.install()
  return fake
}
const SINCE = new Date(NOW.getTime() - 48 * 3_600_000).toISOString()
const day = (d: number, h = 0) => Date.UTC(2026, 11, d, h)
const lists = (z: FakeZernio) => z.requests.map((r) => new URL(r.url)).filter((u) => u.pathname === '/v2/conversations')

describe('CHN1126 group 6: the sweep window', () => {
  // conv-0 changed on the 10th: its messages are from the 7th (before the window), 9th and 10th. conv-1 changed on the 1st: outside it.
  const old = msg(0, 0, day(7))
  const inWindow = [msg(0, 1, day(9)), msg(0, 3, day(10))]
  const setup = () =>
    zernio({
      conversationList: [conv(0, new Date(day(10, 6)).toISOString()), conv(1, new Date(day(1)).toISOString())],
      history: { 'conv-0': [old, ...inWindow], 'conv-1': messagesOf(1, 2, day(1)) },
    })

  it('asks for conversations changed since the event’s timestamp minus 48 hours, the same on a retried step', async () => {
    const z = setup()
    await sweep(makeHost(), { connection_id: 'c1' }, { retryOnce: true })
    const asked = lists(z)
    expect(asked.length).toBeGreaterThanOrEqual(2)
    for (const u of asked) {
      expect(u.searchParams.get('updatedSince')).toBe(SINCE)
      expect(u.searchParams.get('accountId')).toBe(ACCOUNT_ID)
      expect(u.searchParams.get('platform')).toBe('whatsapp')
    }
  })
  it('captures only the messages from that instant, and stops paging a conversation at the first older one', async () => {
    const z = setup()
    const h = makeHost()
    const { out } = await sweep(h)
    const ids = h.recorded.captures.flatMap((c) => c.messages.map((m) => m.provider_message_id))
    expect(ids.sort()).toEqual(inWindow.map((m) => m.id).sort())
    expect(out).toMatchObject({ ended: 'done', captured: 2 })
    const pages = z.requests.filter((r) => r.url.includes('/conversations/conv-0/messages'))
    expect(pages).toHaveLength(1)
    expect(new URL(pages[0]!.url).searchParams.get('sort')).toBe('sent-desc')
    // conv-1 was not listed, so its messages were never asked for.
    expect(z.requests.some((r) => r.url.includes('/conversations/conv-1/messages'))).toBe(false)
  })
  it('a message a webhook already captured captures nothing new', async () => {
    setup()
    const h = makeHost()
    await sweep(h)
    const again = await sweep(h)
    expect(again.out).toMatchObject({ captured: 0, existing: 2 })
  })
  it('stops at its own step budget without chaining', async () => {
    const N = 330
    zernio({
      conversationList: Array.from({ length: N }, (_, i) => conv(i, new Date(day(10, 6)).toISOString())),
      history: Object.fromEntries(Array.from({ length: N }, (_, i) => [`conv-${i}`, messagesOf(i, 1, day(10))])),
    })
    const h = makeHost()
    const { out, step } = await sweep(h)
    expect(out.ended).toBe('budget')
    expect(step.log.length).toBeLessThanOrEqual(PAGE_BUDGET + TERMINAL_STEPS)
    expect(h.recorded.workflowCreations).toEqual([])
    expect(out.captured).toBeLessThan(N)
    expect(out.captured).toBeGreaterThan(200)
  }, 60_000)
})
