import { beforeEach, describe, expect, it } from 'vitest'
import type { CapturedMessage, FakeHost } from '@vibase/connector'
import { createFakeStep, type FakeStep, type FakeStepOptions } from './fake-step.js'
import { PAGE_BUDGET, STEP_CAP, STEP_RETRIES, TERMINAL_STEPS, worstCaseSteps, type RunSummary } from './step.js'
import { MESSAGE_MAX_BYTES } from './read.js'
import { runSync } from './sync.js'
import { ANN, DAY, MINUTE, T0, fill, message, resetMessages, rig, type Rig } from './rig.js'

// [[CHN1132]] groups 2, 3 and 4 ([[CHN211]] D17, planner decisions 3 to 5 and 7): the delta round, the failures in the walk, chaining and one walker per first round, against the fake Microsoft's mailbox.
beforeEach(() => resetMessages())

const run = async (
  r: Rig,
  payload: unknown = { connection_id: 'c1' },
  o: { step?: FakeStepOptions; budget?: number; instanceId?: string } = {},
): Promise<{ out: RunSummary; step: FakeStep }> => {
  const step = createFakeStep(o.step)
  const out = await runSync(
    { payload, timestamp: new Date(r.clock.now), instanceId: o.instanceId ?? 'c1-1' },
    step.step,
    r.host,
    { ...r.deps, ...(o.budget === undefined ? {} : { pageBudget: o.budget }) },
  )
  return { out, step }
}
const capturedIds = (host: FakeHost): string[] =>
  host.recorded.captures.flatMap((c) => c.messages.map((m: CapturedMessage) => m.provider_message_id))
const resume = async (r: Rig, folder: 'inbox' | 'sent') => {
  const v = await r.host.cursor('c1', `${folder}-resume`)
  return v === null ? null : (JSON.parse(v) as { link: string; at: number; stopped?: boolean })
}
const deltaPaths = (r: Rig) => r.ms.graphCalls.filter((c) => c.path.includes('/delta')).map((c) => c.path)

describe('CHN1132 group 2: the delta round', () => {
  it('with no cursor the first round is 30 days of Inbox and Sent Items, created only, ids only, 25 a page, and no other folder', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    fill(r, 'sentitems', 1)
    await run(r)
    const first = r.ms.graphCalls.filter((c) => c.path.includes('/delta'))
    expect(first.map((c) => c.path.split('?')[0])).toEqual([
      '/me/mailFolders/inbox/messages/delta',
      '/me/mailFolders/sentitems/messages/delta',
    ])
    const since = new Date(T0 - 30 * DAY).toISOString()
    for (const c of first) {
      const u = new URL(`https://x${c.path}`)
      expect(u.searchParams.get('changeType')).toBe('created')
      expect(u.searchParams.get('$filter')).toBe(`receivedDateTime ge ${since}`)
      expect(u.searchParams.get('$select')).toBe('id')
      expect(c.prefer).toContain('odata.maxpagesize=25')
      expect(c.prefer).toContain('IdType="ImmutableId"')
    }
    expect(r.ms.graphCalls.some((c) => /mailFolders\/(drafts|junkemail|deleteditems|archive)/i.test(c.path))).toBe(
      false,
    )
  })

  it('captures what is inside the 30 days and nothing older', async () => {
    const r = rig()
    const fresh = fill(r, 'inbox', 2)
    fill(r, 'inbox', 1, { ageMs: 31 * DAY })
    const { out } = await run(r)
    expect(capturedIds(r.host).sort()).toEqual(fresh.map((m) => m.id).sort())
    expect(out).toMatchObject({ ended: 'done', captured: 2 })
  })

  it('one step per page: 60 messages at 25 a page are three page steps for the Inbox', async () => {
    const r = rig()
    fill(r, 'inbox', 60)
    const { step } = await run(r)
    expect(step.names().filter((n) => n.startsWith('page-inbox'))).toHaveLength(3)
    expect(step.names().filter((n) => n.startsWith('page-sent'))).toHaveLength(1)
    expect(capturedIds(r.host)).toHaveLength(60)
  })

  it('ids the host reports as captured are never fetched', async () => {
    const r = rig()
    const [a, b, c] = fill(r, 'inbox', 3)
    await run(r)
    r.mailbox.add(ANN.id, 'inbox', message()) // M4 arrives
    // a second first-round-like run: drop the cursor so the 30 day round lists all four again
    await r.host.setCursor('c1', 'inbox', null)
    r.ms.graphCalls.length = 0
    await run(r)
    const fetched = r.ms.graphCalls
      .filter((x) => /^\/me\/messages\/[^/?]+\?/.test(x.path))
      .map((x) => x.path.split('?')[0])
    expect(fetched).toEqual(['/me/messages/M4'])
    expect([a, b, c].every((m) => !fetched.includes(`/me/messages/${m!.id}`))).toBe(true)
  })

  it('capture is given at most 25 messages per call', async () => {
    const r = rig()
    fill(r, 'inbox', 60)
    await run(r)
    expect(r.host.recorded.captures.length).toBeGreaterThanOrEqual(3)
    expect(r.host.recorded.captures.every((c) => c.messages.length <= 25)).toBe(true)
  })

  it('capture is given at most 25 messages even when Graph answers a page larger than it was asked for', async () => {
    const r = rig()
    r.mailbox.pageSize = 60
    fill(r, 'inbox', 60)
    await run(r)
    expect(capturedIds(r.host)).toHaveLength(60)
    const sizes = r.host.recorded.captures.map((c) => c.messages.length)
    expect(sizes.every((n) => n <= 25)).toBe(true)
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(60)
  })

  it('saves the final delta link per folder; the next run starts from it and captures only what is new', async () => {
    const r = rig()
    fill(r, 'inbox', 3)
    fill(r, 'sentitems', 2)
    await run(r)
    expect(await r.host.cursor('c1', 'inbox')).toMatch(/\/me\/mailFolders\/inbox\/messages\/delta\?\$deltatoken=/)
    expect(await r.host.cursor('c1', 'sent')).toMatch(/\/me\/mailFolders\/sentitems\/messages\/delta\?\$deltatoken=/)
    expect(await r.host.cursor('c1', 'inbox-resume')).toBeNull()
    const before = capturedIds(r.host).length
    const [fresh] = fill(r, 'inbox', 1)
    r.ms.graphCalls.length = 0
    const { out } = await run(r, { connection_id: 'c1' }, { instanceId: 'c1-2' })
    expect(deltaPaths(r).every((p) => p.includes('$deltatoken='))).toBe(true)
    expect(deltaPaths(r).some((p) => p.includes('$filter'))).toBe(false)
    expect(capturedIds(r.host).slice(before)).toEqual([fresh!.id])
    expect(out.captured).toBe(1)
  })

  it('every step returns plain data (structured-cloneable, a retry after a lost result is harmless)', async () => {
    const r = rig()
    fill(r, 'inbox', 30)
    fill(r, 'sentitems', 3)
    const { out } = await run(r, { connection_id: 'c1' }, { step: { retryOnce: true } })
    expect(out.ended).toBe('done')
    expect(new Set(capturedIds(r.host)).size).toBe(33)
  })

  it('never has more than 4 Graph requests in flight', async () => {
    const r = rig()
    r.mailbox.holdMs = 4
    fill(r, 'inbox', 24)
    await run(r)
    expect(capturedIds(r.host)).toHaveLength(24)
    expect(r.mailbox.maxInFlight).toBeGreaterThanOrEqual(2)
    expect(r.mailbox.maxInFlight).toBeLessThanOrEqual(4)
  })
})

describe('CHN1132 group 3: failures in the walk', () => {
  const stopped = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ name: 'SyncStoppedError' })

  it.each([
    ['a 410', { status: 410, code: 'syncStateNotFound' }],
    ['syncStateNotFound under another status', { status: 400, code: 'syncStateNotFound' }],
  ])('%s clears the cursor and starts a fresh 30-day round', async (_name, answer) => {
    const r = rig()
    const [a] = fill(r, 'inbox', 1)
    await run(r) // a cursor, M1 captured
    expect(await r.host.cursor('c1', 'inbox')).not.toBeNull()
    const [b] = fill(r, 'inbox', 1)
    r.mailbox.fail(/\/messages\/delta\?\$deltatoken/, answer)
    r.ms.graphCalls.length = 0
    const { out } = await run(r, { connection_id: 'c1' }, { instanceId: 'c1-2' })
    const paths = deltaPaths(r).filter((p) => p.includes('/inbox/'))
    expect(paths[0]).toContain('$deltatoken')
    expect(paths[1]).toContain('$filter') // a fresh first round
    // the captured one is dropped by `known`, the new one captured
    expect(capturedIds(r.host)).toEqual([a!.id, b!.id])
    expect(out.ended).toBe('done')
    expect(await r.host.cursor('c1', 'inbox')).toMatch(/\$deltatoken=/)
  })

  it('a reset drops the old delta link: a fresh round that stops midway is resumed, never the stale link', async () => {
    const r = rig()
    fill(r, 'inbox', 1)
    await run(r)
    fill(r, 'inbox', 40)
    r.mailbox.fail(/\/messages\/delta\?\$deltatoken/, { status: 410, code: 'syncStateNotFound' })
    r.mailbox.fail(/\$skiptoken/, ...Array.from({ length: 3 }, () => ({ status: 500, code: 'InternalServerError' })))
    const step = createFakeStep()
    await stopped(runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-2' }, step.step, r.host, r.deps))
    expect(await r.host.cursor('c1', 'inbox')).toBeNull()
    expect((await resume(r, 'inbox'))!.link).toContain('$skiptoken')
  })

  it('a 429 with Retry-After sleeps that long and goes on', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    r.mailbox.fail(/\/inbox\/messages\/delta/, {
      status: 429,
      code: 'TooManyRequests',
      headers: { 'retry-after': '7' },
    })
    const { out, step } = await run(r)
    expect(step.sleeps()).toEqual([7000])
    expect(out.captured).toBe(2)
  })

  it('a 429 without Retry-After sleeps 30 s doubling, five times, then the run stops with its point kept', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    const six = Array.from({ length: 6 }, () => ({ status: 429, code: 'TooManyRequests' }))
    r.mailbox.fail(/\/inbox\/messages\/delta/, ...six)
    const step = createFakeStep()
    await stopped(runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-1' }, step.step, r.host, r.deps))
    expect(step.sleeps()).toEqual([30_000, 60_000, 120_000, 240_000, 480_000])
    expect(await resume(r, 'inbox')).toMatchObject({ stopped: true })
    expect(capturedIds(r.host)).toEqual([])
  })

  it('a message 404 between the page and its fetch is skipped and counted, and the page goes on', async () => {
    const r = rig()
    const [a, b, c] = fill(r, 'inbox', 3)
    r.mailbox.vanish(ANN.id, b!.id)
    const { out } = await run(r)
    expect(capturedIds(r.host)).toEqual([a!.id, c!.id])
    expect(out.skipped).toMatchObject({ message_gone: 1 })
    expect(out.ended).toBe('done')
  })

  it('a 5xx past the step’s retries stops the run with the point kept, and a later run resumes there without re-reading a page', async () => {
    const r = rig()
    fill(r, 'inbox', 40)
    // the first page answers; the second fails on every attempt of its step
    let calls = 0
    const real = r.ms.graphRequestHandler!
    r.ms.graphRequestHandler = async (req, url, account) => {
      if (url.pathname.endsWith('/delta') || url.search.includes('$skiptoken')) {
        calls++
        if (calls >= 2 && calls <= 1 + STEP_RETRIES + 1)
          return new Response(JSON.stringify({ error: { code: 'InternalServerError', message: 'x' } }), { status: 500 })
      }
      return real(req, url, account)
    }
    const step = createFakeStep()
    await stopped(runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-1' }, step.step, r.host, r.deps))
    expect(capturedIds(r.host)).toHaveLength(25)
    const held = await resume(r, 'inbox')
    expect(held).toMatchObject({ stopped: true })
    expect(held!.link).toContain('$skiptoken')
    r.mailbox.deltaCalls.length = 0
    const { out } = await run(r, { connection_id: 'c1' }, { instanceId: 'c1-2' })
    expect(r.mailbox.deltaCalls.filter(([f]) => f === 'inbox')).toEqual([['inbox', 'next']])
    expect(new Set(capturedIds(r.host)).size).toBe(40)
    expect(capturedIds(r.host)).toHaveLength(40)
    expect(out.ended).toBe('done')
  })

  it('a Graph 401 sets reauth_required, ends the run quietly after one attempt, and keeps the point', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    r.mailbox.fail(/\/inbox\/messages\/delta/, { status: 401, code: 'InvalidAuthenticationToken' })
    const { out, step } = await run(r)
    expect(out.ended).toBe('stopped')
    expect(r.host.recorded.statuses).toEqual([
      { connection_id: 'c1', status: 'reauth_required', reason: 'microsoft_grant_invalid' },
    ])
    expect(Math.max(...Object.values(step.attempts))).toBe(1)
    expect(await resume(r, 'inbox')).toMatchObject({ stopped: true })
    // reconnecting restores active; the next run picks the folder up
    await r.host.setStatus('c1', 'active')
    const again = await run(r, { connection_id: 'c1' }, { instanceId: 'c1-2' })
    expect(again.out.captured).toBe(2)
  })

  it.each([
    ['gone', { connections: [] }],
    ['reauth_required', { connections: [{ id: 'c1', capabilities: ['capture'], status: 'reauth_required' as const }] }],
    ['suspended', { connections: [{ id: 'c1', capabilities: ['capture'], status: 'suspended' as const }] }],
    ['without capture', { connections: [{ id: 'c1', capabilities: ['send'] as const }] }],
  ])('a connection that is %s ends the run with no Graph call', async (_name, o) => {
    const r = rig({ connections: o.connections as never })
    const { out } = await run(r)
    expect(out).toMatchObject({ ended: 'gone', captured: 0 })
    expect(r.ms.graphCalls).toEqual([])
    expect(r.ms.tokenCalls).toEqual([])
  })

  it('params with no connection id throw by name', async () => {
    const r = rig()
    for (const payload of [null, {}, { connection_id: '' }, { connection_id: 7 }])
      await expect(run(r, payload)).rejects.toMatchObject({ name: 'OutlookWorkflowParamsError' })
  })
})

describe('CHN1132 group 4: chaining and one walker', () => {
  it('the page budget is pinned and its worst case is under the 1,024-step cap', () => {
    expect(PAGE_BUDGET).toBe(300)
    expect(worstCaseSteps()).toBe((300 + TERMINAL_STEPS) * (STEP_RETRIES + 1))
    expect(worstCaseSteps()).toBeLessThan(STEP_CAP)
    expect(worstCaseSteps(PAGE_BUDGET + 40)).toBeGreaterThanOrEqual(STEP_CAP)
  })

  /** Runs a sync and every instance it chains to, each from the params the last one created. */
  const chain = async (r: Rig, budget: number) => {
    const instances: Array<{ out: RunSummary; payload: unknown; id: string }> = []
    let payload: unknown = { connection_id: 'c1' }
    let id = 'c1-start'
    let seen = 0
    for (let n = 0; n < 12; n++) {
      const { out } = await run(r, payload, { budget, instanceId: id })
      instances.push({ out, payload, id })
      const created = r.host.recorded.workflowCreations.slice(seen)
      seen = r.host.recorded.workflowCreations.length
      if (out.ended !== 'chained') break
      const next = created.at(-1)!
      expect(next.name).toBe('sync')
      payload = next.options!.params
      id = next.options!.id!
    }
    return instances
  }

  it('at the budget the run starts the next instance with folder, link and seq, and the chain captures every message once', async () => {
    const r = rig()
    const inbox = fill(r, 'inbox', 100)
    const sent = fill(r, 'sentitems', 30)
    const instances = await chain(r, 2)
    expect(instances.length).toBeGreaterThanOrEqual(3)
    expect(instances.at(-1)!.out.ended).toBe('done')
    const second = instances[1]!
    expect(second.payload).toMatchObject({ connection_id: 'c1', folder: 'inbox', seq: 1 })
    expect((second.payload as { link: string }).link).toContain('$skiptoken')
    expect(second.id).toMatch(/^c1-chain-\d+-1$/)
    expect(capturedIds(r.host)).toHaveLength(130)
    expect(new Set(capturedIds(r.host))).toEqual(new Set([...inbox, ...sent].map((m) => m.id)))
    expect(await r.host.cursor('c1', 'inbox')).toMatch(/\$deltatoken=/)
    expect(await r.host.cursor('c1', 'sent')).toMatch(/\$deltatoken=/)
    expect(r.mailbox.deltaCalls.filter(([f, k]) => f === 'inbox' && k === 'first')).toHaveLength(1)
  })

  it('a chain that continues a folder is not held back by the resume point it saved itself, while a plain run is', async () => {
    const r = rig()
    fill(r, 'inbox', 60)
    const first = await run(r, { connection_id: 'c1' }, { budget: 2 })
    expect(first.out.ended).toBe('chained')
    const params = r.host.recorded.workflowCreations.at(-1)!.options!.params
    expect((await resume(r, 'inbox'))!.stopped).not.toBe(true)
    const before = capturedIds(r.host).length
    r.ms.graphCalls.length = 0
    const plain = await run(r, { connection_id: 'c1' }, { instanceId: 'c1-2' })
    expect(r.ms.graphCalls.some((c) => c.path.includes('/inbox/'))).toBe(false)
    expect(plain.out.captured).toBe(0)
    const cont = await run(r, params, { instanceId: 'c1-chain-x-1' })
    expect(cont.out.captured).toBe(60 - before)
    expect(capturedIds(r.host)).toHaveLength(60)
  })

  const heldBy = async (r: Rig, o: { agoMs: number; stopped?: boolean }) => {
    const link = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=0~5~25~'
    await r.host.setCursor(
      'c1',
      'inbox-resume',
      JSON.stringify({ link, at: T0 - o.agoMs, ...(o.stopped ? { stopped: true } : {}) }),
    )
    return link
  }

  it('a plain run skips a first-round folder a live walker holds and walks the other', async () => {
    const r = rig()
    fill(r, 'inbox', 3)
    fill(r, 'sentitems', 2)
    await heldBy(r, { agoMs: 10 * MINUTE })
    const { out } = await run(r)
    expect(r.ms.graphCalls.some((c) => c.path.includes('/inbox/'))).toBe(false)
    expect(deltaPaths(r).some((p) => p.includes('/sentitems/'))).toBe(true)
    expect(out.captured).toBe(2)
  })

  it('a resume point older than two hours, or marked stopped, is resumed from its link', async () => {
    for (const o of [{ agoMs: 3 * 3_600_000 }, { agoMs: MINUTE, stopped: true }]) {
      const r = rig()
      fill(r, 'inbox', 3)
      const link = await heldBy(r, o)
      await run(r)
      const inboxCalls = r.ms.graphCalls.filter((c) => c.path.includes('/inbox/messages/delta'))
      expect(inboxCalls[0]!.path).toBe(link.slice('https://graph.microsoft.com/v1.0'.length))
    }
  })

  it('a folder with a delta link runs whatever a resume point says', async () => {
    const r = rig()
    fill(r, 'inbox', 1)
    await run(r)
    await heldBy(r, { agoMs: MINUTE })
    r.ms.graphCalls.length = 0
    await run(r, { connection_id: 'c1' }, { instanceId: 'c1-2' })
    expect(r.ms.graphCalls.some((c) => c.path.includes('/inbox/messages/delta?$deltatoken'))).toBe(true)
  })
})

describe('CHN1132 review 1: a page step holds bounded bytes', () => {
  const MIB = 1024 * 1024

  it('a message over 32 MiB is skipped and counted too_large, its MIME is never requested and the walk goes on', async () => {
    const r = rig()
    const [a, big, c] = [
      fill(r, 'inbox', 1)[0]!,
      fill(r, 'inbox', 1, { size: MESSAGE_MAX_BYTES + 1 })[0]!,
      fill(r, 'inbox', 1)[0]!,
    ]
    const { out } = await run(r)
    expect(capturedIds(r.host)).toEqual([a.id, c.id])
    expect(out.skipped).toMatchObject({ too_large: 1 })
    expect(out.ended).toBe('done')
    expect(r.ms.graphCalls.some((x) => x.path.startsWith(`/me/messages/${big.id}/`))).toBe(false)
    expect(r.ms.graphCalls.some((x) => x.path.startsWith(`/me/messages/${big.id}?`))).toBe(true)
  })

  it('holds at most 32 MiB (reads in flight plus the batch not yet captured) and captures before the page’s last read', async () => {
    const r = rig()
    r.mailbox.holdMs = 3
    fill(r, 'inbox', 10, { size: 10 * MIB })
    const sizes = new Map<string, number>()
    const held = new Map<string, number>()
    let peak = 0
    let reads = 0
    let capturesBeforeLastRead = -1
    r.mailbox.onRead = (id, size) => {
      reads++
      sizes.set(id, size)
      held.set(id, size)
      peak = Math.max(
        peak,
        [...held.values()].reduce((n, v) => n + v, 0),
      )
      // the MIME of the tenth message starts: how many captures have already run
      if (sizes.size === 10 && capturesBeforeLastRead < 0) capturesBeforeLastRead = r.host.recorded.captures.length
    }
    const real = r.host.capture.bind(r.host)
    const host = {
      ...r.host,
      capture: async (id: string, messages: readonly CapturedMessage[]) => {
        const answer = await real(id, messages)
        for (const m of messages) held.delete(m.provider_message_id)
        return answer
      },
    }
    const step = createFakeStep()
    await runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-1' }, step.step, host, r.deps)
    expect(new Set(capturedIds(r.host)).size).toBe(10)
    expect(reads).toBeGreaterThanOrEqual(10)
    expect(peak).toBeGreaterThan(0)
    expect(peak).toBeLessThanOrEqual(32 * MIB)
    expect(capturesBeforeLastRead).toBeGreaterThanOrEqual(1)
  })

  it('stops starting message reads after the first failure and settles the reads in flight before the step answers', async () => {
    const r = rig()
    r.mailbox.holdMs = 6
    fill(r, 'inbox', 10)
    r.mailbox.fail(/^GET \/me\/messages\/M2\?/, {
      status: 429,
      code: 'TooManyRequests',
      headers: { 'retry-after': '1' },
    })
    const step = createFakeStep()
    let atSleep: { calls: string[]; inFlight: number } | null = null
    const watched = {
      ...step.step,
      sleep: async (name: string, ms: number) => {
        atSleep ??= {
          calls: r.ms.graphCalls
            .filter((c) => /^\/me\/messages\/M\d+\?/.test(c.path))
            .map((c) => c.path.split('?')[0]!),
          inFlight: r.mailbox.inFlight,
        }
        return step.step.sleep(name, ms)
      },
    } as typeof step.step
    await runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-1' }, watched, r.host, r.deps)
    expect(atSleep).not.toBeNull()
    expect(atSleep!.calls.length).toBeLessThanOrEqual(4)
    expect(atSleep!.calls).not.toContain('/me/messages/M5')
    expect(atSleep!.inFlight).toBe(0)
    // the throttled page is read again after the sleep: every message ends captured once
    expect(new Set(capturedIds(r.host)).size).toBe(10)
  })

  it('a message with no size property is read while no other message is held (it reserves the whole budget)', async () => {
    const r = rig()
    r.mailbox.holdMs = 3
    fill(r, 'inbox', 4, { noSize: true })
    const held = new Set<string>()
    let peak = 0
    r.mailbox.onRead = (id) => {
      held.add(id)
      peak = Math.max(peak, held.size)
    }
    const real = r.host.capture.bind(r.host)
    const host = {
      ...r.host,
      capture: async (id: string, messages: readonly CapturedMessage[]) => {
        const answer = await real(id, messages)
        for (const m of messages) held.delete(m.provider_message_id)
        return answer
      },
    }
    const step = createFakeStep()
    await runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-1' }, step.step, host, r.deps)
    expect(new Set(capturedIds(r.host)).size).toBe(4)
    expect(peak).toBe(1)
  })

  it('a chain instance that already exists is a chain that was started', async () => {
    const r = rig()
    fill(r, 'inbox', 60)
    const refusing = {
      ...r.host,
      workflow: (name: string) => ({
        create: async () => {
          throw new Error('instance.already_exists')
        },
        get: async () => ({ id: name }),
      }),
    }
    const step = createFakeStep()
    const out = await runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-1' }, step.step, refusing, {
      ...r.deps,
      pageBudget: 2,
    })
    expect(out.ended).toBe('chained')
  })
})

// CHN1152 (D3, D4) for Outlook (#1158): what a sync tells the connection through `host.recordSync`.
describe('#1158: the sync records its outcome', () => {
  const outcomes = (r: Rig) => r.host.recorded.syncs.map((s) => s.outcome)

  it('a sync that brings every folder up to date records ok once, as its own plain-data step', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    const { out, step } = await run(r)
    expect(out.ended).toBe('done')
    expect(outcomes(r)).toEqual([{ ok: true }])
    expect(step.names().filter((n) => n.startsWith('record'))).toHaveLength(1)
  })

  it('a later sync (delta links held) records ok again', async () => {
    const r = rig()
    fill(r, 'inbox', 1)
    await run(r)
    await run(r, { connection_id: 'c1' }, { instanceId: 'c1-2' })
    expect(outcomes(r)).toEqual([{ ok: true }, { ok: true }])
  })

  it('a chained run records nothing', async () => {
    const r = rig()
    fill(r, 'inbox', 60)
    const { out } = await run(r, { connection_id: 'c1' }, { budget: 2 })
    expect(out.ended).toBe('chained')
    expect(outcomes(r)).toEqual([])
  })

  it('a run that holds every folder (a live resume point on both) records nothing', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    const link = (f: string) => `https://graph.microsoft.com/v1.0/me/mailFolders/${f}/messages/delta?$skiptoken=0~5~25~`
    for (const [name, f] of [
      ['inbox', 'inbox'],
      ['sent', 'sentitems'],
    ] as const)
      await r.host.setCursor('c1', `${name}-resume`, JSON.stringify({ link: link(f), at: T0 - 10 * MINUTE }))
    const { out } = await run(r)
    expect(out.ended).toBe('held')
    expect(outcomes(r)).toEqual([])
  })

  it('a mixed run (Sent walked to its delta link, Inbox held by a live walker) records nothing: the Inbox history is still arriving', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    fill(r, 'sentitems', 1)
    await r.host.setCursor(
      'c1',
      'inbox-resume',
      JSON.stringify({
        link: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=0~5~25~',
        at: T0 - 10 * MINUTE,
      }),
    )
    const { out } = await run(r)
    expect(out.captured).toBe(1)
    expect(outcomes(r)).toEqual([])
  })

  it('a connection that is gone records nothing', async () => {
    const r = rig({ connections: [] })
    const { out } = await run(r)
    expect(out.ended).toBe('gone')
    expect(outcomes(r)).toEqual([])
  })

  it('a Graph 401 (stopped, the status is the reauth reason) records nothing', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    r.mailbox.fail(/\/inbox\/messages\/delta/, { status: 401, code: 'InvalidAuthenticationToken' })
    const { out } = await run(r)
    expect(out.ended).toBe('stopped')
    expect(outcomes(r)).toEqual([])
  })

  it('throttling that never lifts (429 past the five sleeps) records microsoft_unavailable', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    r.mailbox.fail(
      /\/inbox\/messages\/delta/,
      ...Array.from({ length: 6 }, () => ({ status: 429, code: 'TooManyRequests' })),
    )
    await expect(run(r)).rejects.toMatchObject({ name: 'SyncStoppedError' })
    expect(outcomes(r)).toEqual([{ ok: false, code: 'microsoft_unavailable' }])
  })

  it('a Graph 4xx past the retries stops the run and records nothing (not an outage)', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    r.mailbox.fail(
      /\/inbox\/messages\/delta/,
      ...Array.from({ length: 3 }, () => ({ status: 400, code: 'BadRequest' })),
    )
    await expect(run(r)).rejects.toMatchObject({ name: 'SyncStoppedError' })
    expect(outcomes(r)).toEqual([])
  })

  it('a 5xx past the step’s retries records the outage code microsoft_unavailable and still stops the run', async () => {
    const r = rig()
    fill(r, 'inbox', 1)
    const real = r.ms.graphRequestHandler!
    r.ms.graphRequestHandler = async (req, url, account) => {
      if (url.pathname.endsWith('/delta'))
        return new Response(JSON.stringify({ error: { code: 'InternalServerError', message: 'x' } }), { status: 500 })
      return real(req, url, account)
    }
    const step = createFakeStep()
    await expect(
      runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-1' }, step.step, r.host, r.deps),
    ).rejects.toMatchObject({ name: 'SyncStoppedError' })
    expect(outcomes(r)).toEqual([{ ok: false, code: 'microsoft_unavailable' }])
  })

  it('a replay of the instance (its steps cached by name) records once', async () => {
    const r = rig()
    fill(r, 'inbox', 1)
    const cache = new Map<string, unknown>()
    const cached = {
      async do<T>(name: string, a: unknown, b?: unknown): Promise<T> {
        if (cache.has(name)) return cache.get(name) as T
        const fn = (typeof a === 'function' ? a : b) as () => Promise<T>
        const v = await fn()
        cache.set(name, v)
        return v
      },
      async sleep() {},
    }
    for (let i = 0; i < 2; i++)
      await runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-1' }, cached, r.host, r.deps)
    expect(outcomes(r)).toEqual([{ ok: true }])
  })

  it('a connection that is gone at the record step is not a failure of the run', async () => {
    const r = rig()
    fill(r, 'inbox', 1)
    const real = r.host.recordSync.bind(r.host)
    r.host.recordSync = async (id, o) => {
      await real('nope', o)
    }
    const { out } = await run(r)
    expect(out.ended).toBe('done')
  })
})
