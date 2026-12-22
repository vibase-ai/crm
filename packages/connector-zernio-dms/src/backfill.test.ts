// CHN1126 groups 2 to 4 (D18, 1126.2, 1126.7): the backfill's paging and dedupe, its chain at the step budget, and `429`. Against a fake Zernio only.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runBackfill } from './backfill.js'
import { createFakeStep } from './fake-step.js'
import { createFakeZernio, type FakeZernio } from './fake-zernio.js'
import { ACCOUNT_ID, API_KEY } from './fixtures.js'
import { conv, messagesOf } from './history.js'
import { PAGE_BUDGET, STEP_CAP, STEP_RETRIES, TERMINAL_STEPS, worstCaseSteps } from './step.js'
import { backfill, backfillChain, makeHost, NOW } from './workflow-kit.js'

let fake: FakeZernio | undefined
afterEach(() => {
  fake?.restore()
  fake = undefined
  vi.restoreAllMocks()
})
const zernio = (options: Parameters<typeof createFakeZernio>[0]) => {
  fake = createFakeZernio(options)
  fake.install()
  return fake
}
const messagePages = (z: FakeZernio, id: string) =>
  z.requests.filter((r) => new URL(r.url).pathname === `/v2/conversations/${id}/messages`)

describe('CHN1126 group 2: backfill paging and dedupe (D18, invariant 7, 1126.7)', () => {
  // conv-0: 120 messages (two pages); conv-1: a business-scoped id with no phone number to map, so its three messages are skipped; conv-2: none.
  const setup = () =>
    zernio({
      conversationList: [
        conv(0),
        { ...conv(1), participantId: 'US.ABC123', platformConversationId: 'US.ABC123' },
        conv(2),
      ],
      history: {
        'conv-0': messagesOf(0, 120),
        'conv-1': messagesOf(1, 3).map((m) => ({ ...m, senderPhoneNumber: undefined, senderId: 'US.ABC123' })),
        'conv-2': [],
      },
    })

  it('pages the conversations, then each one’s messages oldest first, 100 a page, captured 25 at a time, one step per page', async () => {
    const z = setup()
    const h = makeHost()
    const { out, step } = await backfill(h)
    const asked = z.requests.map((r) => new URL(r.url))
    const list = asked.filter((u) => u.pathname === '/v2/conversations')
    expect(list).toHaveLength(1)
    expect(Object.fromEntries(list[0]!.searchParams)).toMatchObject({
      accountId: ACCOUNT_ID,
      platform: 'whatsapp',
      limit: '100',
    })
    expect(messagePages(z, 'conv-0').map((r) => Object.fromEntries(new URL(r.url).searchParams))).toEqual([
      expect.objectContaining({ sort: 'sent-asc', limit: '100', accountId: ACCOUNT_ID }),
      expect.objectContaining({ sort: 'sent-asc', limit: '100', cursor: 'm100' }),
    ])
    expect(h.recorded.captures.map((c) => c.messages.length)).toEqual([25, 25, 25, 25, 20])
    const ids = h.recorded.captures.flatMap((c) => c.messages.map((m) => m.provider_message_id))
    expect(ids.slice(0, 120)).toEqual(messagesOf(0, 120).map((m) => m.id))
    expect(out).toMatchObject({ ended: 'done', captured: 120, existing: 0, skipped: { no_phone_number: 3 } })
    expect(step.names().filter((n) => n.startsWith('list'))).toHaveLength(1)
    expect(step.names().filter((n) => n.startsWith('messages'))).toHaveLength(4)
  })
  it('every step’s return is plain data (the fake step refuses a class instance or a Date)', async () => {
    setup()
    await expect(backfill(makeHost())).resolves.toBeDefined()
  })
  it('a second run captures nothing twice', async () => {
    setup()
    const h = makeHost()
    await backfill(h)
    const { out } = await backfill(h)
    expect(out).toMatchObject({ captured: 0, existing: 120 })
  })
  it('params with no connection id throw a named error', async () => {
    setup()
    for (const payload of [{}, null, 'x', { connection_id: '' }, { connection_id: 7 }])
      await expect(backfill(makeHost(), payload)).rejects.toMatchObject({ name: 'ZernioWorkflowParamsError' })
  })
  it('params that are missing altogether throw the same named error', async () => {
    setup()
    const s = createFakeStep()
    await expect(runBackfill({ timestamp: NOW }, s.step, makeHost())).rejects.toMatchObject({
      name: 'ZernioWorkflowParamsError',
    })
  })
  it('a connection that is gone, or holds no capture, ends quietly without a request', async () => {
    const z = setup()
    expect((await backfill(makeHost(), { connection_id: 'nope' })).out.ended).toBe('gone')
    expect((await backfill(makeHost('active', { capabilities: ['send'] }))).out.ended).toBe('gone')
    expect(z.requests).toEqual([])
  })
  it('the key is in no returned summary', async () => {
    setup()
    expect(JSON.stringify((await backfill(makeHost())).out)).not.toContain(API_KEY)
  })
})

describe('CHN1126 group 3: the chain at the step budget (1126.2)', () => {
  it('pins the budget: (pages + terminal steps) x (retries + 1) is under Cloudflare’s 1,024', () => {
    expect([PAGE_BUDGET, TERMINAL_STEPS, STEP_RETRIES, STEP_CAP]).toEqual([300, 4, 2, 1024])
    expect(worstCaseSteps()).toBe(912)
    expect(worstCaseSteps()).toBeLessThan(STEP_CAP)
    expect(worstCaseSteps(PAGE_BUDGET + 40)).toBeGreaterThan(STEP_CAP - 1)
  })
  it('a workspace bigger than one instance holds is captured exactly once across the chain', async () => {
    const N = 330
    const z = zernio({
      conversationList: Array.from({ length: N }, (_, i) => conv(i)),
      history: Object.fromEntries(Array.from({ length: N }, (_, i) => [`conv-${i}`, messagesOf(i, 1)])),
    })
    const h = makeHost()
    const instances = await backfillChain(h)
    expect(instances.length).toBeGreaterThan(1)
    expect(instances.map((i) => i.out.ended)).toEqual([...instances.slice(0, -1).map(() => 'chained'), 'done'])
    for (const i of instances) {
      expect(i.step.log.length).toBeLessThanOrEqual(PAGE_BUDGET + TERMINAL_STEPS)
      expect(i.step.worstCase()).toBeLessThan(STEP_CAP)
    }
    expect(h.recorded.workflowCreations.map((c) => c.options!.id)).toEqual(
      instances.slice(0, -1).map((_, n) => `c1-${n + 1}`),
    )
    // Each page once: no conversation's messages are fetched twice, and every message is captured once.
    for (let i = 0; i < N; i++) expect(messagePages(z, `conv-${i}`)).toHaveLength(1)
    const ids = h.recorded.captures.flatMap((c) => c.messages.map((m) => m.provider_message_id))
    expect(ids).toHaveLength(N)
    expect(new Set(ids).size).toBe(N)
    expect(instances.reduce((n, i) => n + i.out.captured, 0)).toBe(N)
  }, 60_000)
})

describe('CHN1126 group 4: 429 resumes (D18)', () => {
  const run = async (answer: { status: number; body?: unknown; headers?: Record<string, string> }) => {
    const z = zernio({
      conversationList: [conv(0)],
      history: { 'conv-0': messagesOf(0, 150) },
      intercept: (c) =>
        c.path === '/conversations/conv-0/messages' && c.query.get('cursor') === 'm100' && c.nth === 2
          ? answer
          : undefined,
    })
    const h = makeHost()
    const { out, step } = await backfill(h)
    return { z, h, out, step }
  }
  it('a 429 with retryAfterSeconds sleeps that long and re-fetches that page only', async () => {
    const { z, out, step } = await run({
      status: 429,
      body: { error: { code: 'rate_limited', details: { scope: 'minute', limit: 60, retryAfterSeconds: 7 } } },
    })
    expect(step.sleeps()).toEqual([7000])
    const asked = messagePages(z, 'conv-0').map((r) => new URL(r.url).searchParams.get('cursor'))
    expect(asked).toEqual([null, 'm100', 'm100'])
    expect(out).toMatchObject({ ended: 'done', captured: 150, existing: 0 })
  })
  it('the Retry-After header is used when the body names none', async () => {
    const { step } = await run({
      status: 429,
      body: { error: { code: 'rate_limited' } },
      headers: { 'retry-after': '3' },
    })
    expect(step.sleeps()).toEqual([3000])
  })
})
