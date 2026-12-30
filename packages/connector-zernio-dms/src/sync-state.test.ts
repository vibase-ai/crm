// CHN1152 groups 4 to 6 (D6, D7, D8): what the backfill and the sweep record of a connection's sync through `host.recordSync`, and the one line each backfill instance end logs. Against a fake Zernio and the kit's fake host.
import type { SyncOutcome } from '@vibase/connector'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runBackfill } from './backfill.js'
import { createFakeStep } from './fake-step.js'
import { createFakeZernio, type FakeZernio } from './fake-zernio.js'
import { ACCOUNT_ID, API_KEY, OWN_NUMBER } from './fixtures.js'
import { conv, messagesOf } from './history.js'
import { HOUR_MS, MAX_WAIT_HOURS, PAGE_BUDGET } from './step.js'
import { event, backfill, backfillChain, makeHost, sweep } from './workflow-kit.js'

let fake: FakeZernio | undefined
afterEach(() => {
  fake?.restore()
  fake = undefined
  vi.restoreAllMocks()
})
const z = (options: Parameters<typeof createFakeZernio>[0]) => {
  fake = createFakeZernio(options)
  fake.install()
  return fake
}
const DOWN = { status: 503, body: { error: { code: 'unavailable' } } }
const REJECTED = { status: 401, body: { error: { code: 'invalid_credentials' } } }
const DAY10 = Date.UTC(2026, 11, 10)
const OK: SyncOutcome = { ok: true }
const UNREACHABLE: SyncOutcome = { ok: false, code: 'zernio_unreachable' }
const INCOMPLETE: SyncOutcome = { ok: false, code: 'zernio_history_incomplete' }
const syncs = (h: ReturnType<typeof makeHost>) => h.recorded.syncs.map((s) => s.outcome)
const small = (extra: Partial<Parameters<typeof createFakeZernio>[0]> = {}) =>
  z({ conversationList: [conv(0)], history: { 'conv-0': messagesOf(0, 3) }, ...extra })
const many = (n: number) =>
  z({
    conversationList: Array.from({ length: n }, (_, i) => conv(i)),
    history: Object.fromEntries(Array.from({ length: n }, (_, i) => [`conv-${i}`, messagesOf(i, 1)])),
  })

describe('CHN1152 group 4: the backfill records its ends (D6)', () => {
  it('done records ok once, and a second connection read finds nothing else recorded', async () => {
    small()
    const h = makeHost()
    const { out } = await backfill(h)
    expect(out.ended).toBe('done')
    expect(syncs(h)).toEqual([OK])
    expect(h.recorded.syncs[0]!.connection_id).toBe('c1')
  })
  it('an outage on the account read at the start records zernio_unreachable once across the hourly waits, then ok', async () => {
    small({ intercept: (c) => (c.path === `/accounts/${ACCOUNT_ID}` && c.nth <= 4 ? DOWN : undefined) })
    const h = makeHost()
    const { out, step } = await backfill(h)
    expect(step.sleeps()).toEqual([HOUR_MS, HOUR_MS, HOUR_MS, HOUR_MS])
    expect(out.ended).toBe('done')
    expect(syncs(h)).toEqual([UNREACHABLE, OK])
  })
  it('an outage at a page records zernio_unreachable when the wait starts, then ok when the walk is done', async () => {
    small({
      conversationList: [conv(0)],
      history: { 'conv-0': messagesOf(0, 150) },
      intercept: (c) =>
        c.path === '/conversations/conv-0/messages' && c.query.get('cursor') === 'm100' && c.nth === 2
          ? DOWN
          : undefined,
    })
    const h = makeHost()
    const { out } = await backfill(h)
    expect(out).toMatchObject({ ended: 'done', captured: 150 })
    expect(syncs(h)).toEqual([UNREACHABLE, OK])
  })
  it('an outage that outlasts 7 days records zernio_unreachable, then zernio_history_incomplete when it gives up, and never ok', async () => {
    small({ intercept: () => DOWN })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const h = makeHost()
    const instances = await backfillChain(h)
    expect(instances.at(-1)!.out.ended).toBe('gave_up')
    expect(instances.flatMap((i) => i.step.sleeps())).toHaveLength(MAX_WAIT_HOURS)
    expect(syncs(h)).toEqual([UNREACHABLE, INCOMPLETE])
  })
  it('a rejected key that stays rejected records only zernio_history_incomplete at the give-up (the status change carries the key reason)', async () => {
    small({ intercept: (c) => (c.path !== '/messages' ? REJECTED : undefined) })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const h = makeHost()
    const instances = await backfillChain(h)
    expect(instances.at(-1)!.out.ended).toBe('gave_up')
    expect(syncs(h)).toEqual([INCOMPLETE])
    expect(h.recorded.statuses).toEqual([
      { connection_id: 'c1', status: 'reauth_required', reason: 'zernio_key_rejected' },
    ])
  })
  it('a wait on a rejected key or on an account that needs reconnection records nothing of its own, and ok once the walk is done', async () => {
    small({
      conversationList: [conv(0)],
      history: { 'conv-0': messagesOf(0, 150) },
      intercept: (c) =>
        c.path === '/conversations/conv-0/messages' && c.query.get('cursor') === 'm100' && c.nth === 2
          ? REJECTED
          : undefined,
    })
    const a = makeHost()
    expect((await backfill(a)).out.ended).toBe('done')
    expect(syncs(a)).toEqual([OK])
    fake?.restore()
    small({
      intercept: (c) =>
        c.path === `/accounts/${ACCOUNT_ID}` && c.nth === 1
          ? { status: 200, body: { id: ACCOUNT_ID, status: 'connected', needsReconnection: true } }
          : undefined,
    })
    const b = makeHost()
    expect((await backfill(b)).out.ended).toBe('done')
    expect(syncs(b)).toEqual([OK])
  })
  it('a connection that is gone, one without capture and a suspended one record nothing', async () => {
    small()
    const gone = makeHost()
    expect((await backfill(gone, { connection_id: 'nope' })).out.ended).toBe('gone')
    const noCapture = makeHost('active', { capabilities: ['send'] })
    expect((await backfill(noCapture)).out.ended).toBe('gone')
    const suspended = makeHost('suspended')
    expect((await backfill(suspended)).out.ended).toBe('gone')
    expect([syncs(gone), syncs(noCapture), syncs(suspended)]).toEqual([[], [], []])
  })
  it('a chain records nothing in the instances that chain, and ok once, in the last', async () => {
    many(330)
    const h = makeHost()
    const instances = await backfillChain(h)
    expect(instances.length).toBeGreaterThan(1)
    expect(instances.at(-1)!.out.ended).toBe('done')
    expect(syncs(h)).toEqual([OK])
    const recordSteps = instances.map((i) => i.step.names().filter((n) => n.startsWith('record')).length)
    expect(recordSteps).toEqual([...instances.slice(0, -1).map(() => 0), 1])
  }, 60_000)
  it('a replayed instance does not record twice: the record is a step, answered from the cache', async () => {
    small()
    const h = makeHost()
    const cache = new Map<string, unknown>()
    for (let i = 0; i < 2; i++) {
      const s = createFakeStep({ cache })
      await runBackfill(event({ connection_id: 'c1' }), s.step, h)
    }
    expect(syncs(h)).toEqual([OK])
  })
  // 1 health read, 1 list page per 100 conversations, 1 page per conversation of one message: 295 conversations leave one step of the budget, 296 none.
  it('a walk that ends done with exactly the record step’s budget left records in that instance', async () => {
    many(295)
    const h = makeHost()
    const instances = await backfillChain(h)
    expect(instances).toHaveLength(1)
    expect(instances[0]!.out).toMatchObject({ ended: 'done', steps: PAGE_BUDGET - 1 + 1 })
    expect(syncs(h)).toEqual([OK])
  }, 60_000)
  it('a walk that ends done with none left chains, and the next instance records', async () => {
    many(296)
    const h = makeHost()
    const instances = await backfillChain(h)
    expect(instances.map((i) => i.out.ended)).toEqual(['chained', 'done'])
    expect(instances[0]!.out.steps).toBe(PAGE_BUDGET)
    expect(syncs(h)).toEqual([OK])
    expect(instances[1]!.step.names().filter((n) => n.startsWith('record'))).toHaveLength(1)
  }, 60_000)
})

describe('CHN1152 group 5: the sweep records its ends (D7)', () => {
  const DOWN_LIST = (c: { path: string }) => (c.path === '/conversations' ? DOWN : undefined)
  const world = (extra: Partial<Parameters<typeof createFakeZernio>[0]> = {}) =>
    z({
      conversationList: [conv(0, new Date(DAY10).toISOString())],
      history: { 'conv-0': messagesOf(0, 2, DAY10) },
      ...extra,
    })
  it('done before the backfill recorded its success records nothing; after it, ok', async () => {
    world()
    const h = makeHost()
    expect((await sweep(h)).out.ended).toBe('done')
    expect(syncs(h)).toEqual([])
    expect((await backfill(h)).out.ended).toBe('done')
    expect((await sweep(h)).out.ended).toBe('done')
    expect(syncs(h)).toEqual([OK, OK])
  })
  it('a backfill that gave up leaves the sweep recording nothing on done', async () => {
    world({ intercept: (c) => (c.path === `/accounts/${ACCOUNT_ID}` ? DOWN : undefined) })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const h = makeHost()
    await backfillChain(h)
    fake?.restore()
    world()
    expect((await sweep(h)).out.ended).toBe('done')
    expect(syncs(h)).toEqual([UNREACHABLE, INCOMPLETE])
  })
  it('unavailable (the list, or the account read) records zernio_unreachable', async () => {
    world({ intercept: DOWN_LIST })
    const a = makeHost()
    expect((await sweep(a)).out.ended).toBe('unavailable')
    expect(syncs(a)).toEqual([UNREACHABLE])
    fake?.restore()
    world({ account: DOWN })
    const b = makeHost()
    expect((await sweep(b)).out.ended).toBe('unavailable')
    expect(syncs(b)).toEqual([UNREACHABLE])
  })
  it('rejected, unhealthy, gone and budget record nothing', async () => {
    world({ account: REJECTED })
    const rejected = makeHost()
    expect((await sweep(rejected)).out.ended).toBe('rejected')
    fake?.restore()
    world({ account: { status: 200, body: { id: ACCOUNT_ID, status: 'connected', needsReconnection: true } } })
    const unhealthy = makeHost()
    expect((await sweep(unhealthy)).out.ended).toBe('unhealthy')
    const gone = makeHost()
    expect((await sweep(gone, { connection_id: 'nope' })).out.ended).toBe('gone')
    fake?.restore()
    z({
      conversationList: Array.from({ length: 330 }, (_, i) => conv(i, new Date(DAY10).toISOString())),
      history: Object.fromEntries(Array.from({ length: 330 }, (_, i) => [`conv-${i}`, messagesOf(i, 1, DAY10)])),
    })
    const budget = makeHost()
    await backfill(budget, {
      connection_id: 'c1',
      state: { list_next: null, list_done: true, queue: [], current: null },
    })
    const before = syncs(budget).length
    expect((await sweep(budget)).out.ended).toBe('budget')
    expect([syncs(rejected), syncs(unhealthy), syncs(gone), syncs(budget).length - before]).toEqual([[], [], [], 0])
  }, 60_000)
  it('a replayed sweep does not record twice', async () => {
    world()
    const h = makeHost()
    await backfill(h)
    const cache = new Map<string, unknown>()
    for (let i = 0; i < 2; i++) await sweep(h, { connection_id: 'c1' }, { cache })
    expect(syncs(h)).toEqual([OK, OK])
  })
})

describe('CHN1152 group 6: one line per backfill instance end (D8)', () => {
  const LINE =
    /^\[zernio-dms\] backfill (done|chained|gave_up|gone) \(connection c1\): captured \d+, existing \d+, skipped \d+, rate waits \d+, steps \d+$/
  const lines = (log: { mock: { calls: unknown[][] } }): string[] =>
    log.mock.calls.map((a) => String(a[0])).filter((l) => l.includes('backfill'))
  const spy = () => vi.spyOn(console, 'log').mockImplementation(() => {})
  const rate = { status: 429, body: { error: { code: 'rate_limited', details: { retryAfterSeconds: 2 } } } }

  it('done: one line with the counts, the rate waits equal to the rate sleeps the step saw, and no content', async () => {
    z({
      conversationList: [conv(0), { ...conv(1), participantId: 'US.ABC123', platformConversationId: 'US.ABC123' }],
      history: {
        'conv-0': messagesOf(0, 150),
        'conv-1': messagesOf(1, 3).map((m) => ({ ...m, senderPhoneNumber: undefined, senderId: 'US.ABC123' })),
      },
      intercept: (c) =>
        c.path === '/conversations/conv-0/messages' && c.query.get('cursor') === 'm100' && c.nth <= 2
          ? rate
          : undefined,
    })
    const log = spy()
    const h = makeHost()
    const { out, step } = await backfill(h)
    const rateSleeps = step.names().filter((n) => n.startsWith('rate')).length
    expect(rateSleeps).toBe(1)
    expect(lines(log)).toEqual([
      `[zernio-dms] backfill done (connection c1): captured 150, existing 0, skipped 3, rate waits ${rateSleeps}, steps ${out.steps}`,
    ])
    for (const l of lines(log)) {
      expect(l).toMatch(LINE)
      for (const secret of [API_KEY, OWN_NUMBER, ACCOUNT_ID, 'text 0/', 'Person']) expect(l).not.toContain(secret)
    }
  })
  it('chained, done, gave_up and gone each log exactly one line per instance', async () => {
    many(330)
    const log = spy()
    const instances = await backfillChain(makeHost())
    const got = lines(log)
    expect(got).toHaveLength(instances.length)
    expect(got.map((l) => l.split(' ')[2])).toEqual(instances.map((i) => i.out.ended))
    got.forEach((l) => expect(l).toMatch(LINE))
    fake?.restore()
    log.mockClear()
    small({ intercept: (c) => (c.path !== '/messages' ? REJECTED : undefined) })
    const waits = await backfillChain(makeHost())
    const gotWaits = lines(log)
    expect(gotWaits).toHaveLength(waits.length)
    expect(gotWaits.at(-1)).toMatch(/^\[zernio-dms\] backfill gave_up \(connection c1\)/)
    expect(gotWaits.filter((l) => l.includes('gave up'))).toEqual([])
    fake?.restore()
    log.mockClear()
    small()
    await backfill(makeHost(), { connection_id: 'nope' })
    expect(lines(log)).toEqual([
      '[zernio-dms] backfill gone (connection nope): captured 0, existing 0, skipped 0, rate waits 0, steps 0',
    ])
  }, 60_000)
  it('the first instance’s early gone (the connection vanished between the load and the account read) logs one line', async () => {
    small()
    const h = makeHost()
    let calls = 0
    const vanishing = { ...h, connections: async () => (calls++ === 0 ? await h.connections() : []) }
    const log = spy()
    const s = createFakeStep()
    const out = await runBackfill(event({ connection_id: 'c1' }), s.step, vanishing)
    expect(out.ended).toBe('gone')
    expect(lines(log)).toHaveLength(1)
    expect(lines(log)[0]).toMatch(LINE)
    expect(syncs(h)).toEqual([])
  })
})
