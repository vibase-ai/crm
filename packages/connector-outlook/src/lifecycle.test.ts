import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectorHost } from '@vibase/connector'
import outlook from './index.js'
import { connected } from './connected.js'
import { dispatch } from './tick.js'
import { createFakeStep } from './fake-step.js'
import { MINUTE, fill, resetMessages, rig } from './rig.js'
import { runSync } from './sync.js'

// [[CHN1132]] group 8 ([[CHN211]] D17, D20, planner decision 6): `connected` starts the first round and the subscriptions; the tick only dispatches (invariant 11).
const at = (iso: string) => Date.parse(iso)
const minuteOf = (ms: number) => Math.floor(ms / MINUTE)
const connOf = (c: { options?: { params?: unknown } | undefined }): string => {
  const params = c.options?.params as { connection_id: string } | undefined
  return params === undefined ? '' : params.connection_id
}
const conn = { id: 'c1', account_id: 'ann-id', address: 'ann@contoso.com', capabilities: ['capture', 'send'] as const }
let logs: string[]
beforeEach(() => {
  logs = []
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')))
  vi.spyOn(console, 'error').mockImplementation((...a) => void logs.push(a.join(' ')))
})
afterEach(() => vi.restoreAllMocks())

describe('CHN1132 group 8: connected', () => {
  it('starts sync and maintain with their ids, and a reconnect in another minute starts new ones', async () => {
    const { host } = rig()
    const t1 = at('2026-12-22T10:00:20Z')
    const t2 = at('2026-12-22T10:07:00Z')
    await connected(conn, host, { now: () => t1 })
    await connected(conn, host, { now: () => t2 })
    expect(host.recorded.workflowCreations).toEqual([
      { name: 'sync', options: { id: `c1-connect-${minuteOf(t1)}`, params: { connection_id: 'c1' } } },
      { name: 'maintain', options: { id: `c1-maintain-${minuteOf(t1)}`, params: { connection_id: 'c1' } } },
      { name: 'sync', options: { id: `c1-connect-${minuteOf(t2)}`, params: { connection_id: 'c1' } } },
      { name: 'maintain', options: { id: `c1-maintain-${minuteOf(t2)}`, params: { connection_id: 'c1' } } },
    ])
  })

  it('a connection without capture starts nothing', async () => {
    const { host } = rig()
    await connected({ ...conn, capabilities: ['send'] }, host, { now: () => 0 })
    expect(host.recorded.workflowCreations).toEqual([])
  })

  it('a refused create is one log line (connection id, error class) and never a throw; the other start still goes', async () => {
    const { host } = rig()
    let n = 0
    const refusing: ConnectorHost = {
      ...host,
      workflow: (name) => ({
        create: async (o) => {
          if (n++ === 0) throw new TypeError('no binding')
          await host.workflow(name).create(o)
          return {}
        },
        get: async () => ({}),
      }),
    }
    await expect(connected(conn, refusing, { now: () => 0 })).resolves.toBeUndefined()
    expect(logs.filter((l) => l.includes('c1') && l.includes('TypeError'))).toHaveLength(1)
    expect(host.recorded.workflowCreations.map((c) => c.name)).toEqual(['maintain'])
  })
})

describe('CHN1132 group 8: the tick', () => {
  const many = () =>
    rig({
      connections: [
        { id: 'c1', capabilities: ['capture', 'send'], status: 'active' },
        { id: 'c2', capabilities: ['capture'], status: 'reauth_required' },
        { id: 'c3', capabilities: ['capture'], status: 'suspended' },
        { id: 'c4', capabilities: ['send'], status: 'active' },
        { id: 'c5', capabilities: ['capture'] },
      ],
    })

  it('every 15 minutes, one sync per active connection with capture, none for reauth_required or suspended, and no maintain off the six-hourly slot', async () => {
    const { host } = many()
    const now = at('2026-12-22T12:15:30Z')
    await dispatch(host, now)
    expect(host.recorded.workflowCreations).toEqual([
      { name: 'sync', options: { id: `c1-${minuteOf(at('2026-12-22T12:15:00Z'))}`, params: { connection_id: 'c1' } } },
      { name: 'sync', options: { id: `c5-${minuteOf(at('2026-12-22T12:15:00Z'))}`, params: { connection_id: 'c5' } } },
    ])
  })

  it('on the six-hourly slot it also starts maintain, even a minute late', async () => {
    for (const iso of ['2026-12-22T12:00:00Z', '2026-12-22T12:01:10Z']) {
      const { host } = many()
      await dispatch(host, at(iso))
      expect(host.recorded.workflowCreations.map((c) => [c.name, connOf(c)])).toEqual([
        ['sync', 'c1'],
        ['maintain', 'c1'],
        ['sync', 'c5'],
        ['maintain', 'c5'],
      ])
    }
  })

  it('declares every_minutes 15, and its run is the dispatcher', async () => {
    expect(outlook.tick?.every_minutes).toBe(15)
    const { host } = many()
    await outlook.tick!.run(host)
    expect(host.recorded.workflowCreations.some((c) => c.name === 'sync')).toBe(true)
  })

  it('calls nothing but connections() and workflow().create, and no network (invariant 11)', async () => {
    const fetch = vi.fn(() => Promise.reject(new Error('no network')))
    vi.stubGlobal('fetch', fetch)
    const { host } = many()
    const used: string[] = []
    const watched = new Proxy(host, {
      get(target, prop) {
        used.push(String(prop))
        return Reflect.get(target, prop)
      },
    })
    await dispatch(watched, at('2026-12-22T12:00:00Z'))
    expect(new Set(used)).toEqual(new Set(['connections', 'workflow']))
    expect(fetch).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('a refused create is logged by connection id and class, and the next connection still gets its run', async () => {
    const { host } = many()
    let n = 0
    const refusing: ConnectorHost = {
      ...host,
      workflow: (name) => ({
        create: async (o) => {
          if (n++ === 0) throw new RangeError('exists')
          await host.workflow(name).create(o)
          return {}
        },
        get: async () => ({}),
      }),
    }
    await dispatch(refusing, at('2026-12-22T12:15:00Z'))
    expect(logs.filter((l) => l.includes('c1') && l.includes('RangeError'))).toHaveLength(1)
    expect(host.recorded.workflowCreations.map((c) => connOf(c))).toEqual(['c5'])
  })
})

// #1175: an account connected before the record step existed is given its sync state by the tick alone, with no reconnect (the 15-minute tick starts its sync; the sync, at its delta links, records ok).
describe('#1175: an already-connected account gets its sync state from the tick', () => {
  beforeEach(() => resetMessages())

  it('the tick starts a sync for a connection whose delta links are already held, and running that instance records ok', async () => {
    const r = rig()
    fill(r, 'inbox', 2)
    fill(r, 'sentitems', 1)
    // The account's first round ran earlier, under code that did not record: both folders hold a delta link, nothing was ever recorded.
    const first = createFakeStep()
    await runSync({ payload: { connection_id: 'c1' }, instanceId: 'c1-old' }, first.step, r.host, r.deps)
    r.host.recorded.syncs.length = 0
    expect(r.host.recorded.syncs).toEqual([])

    await dispatch(r.host, r.clock.now + 15 * MINUTE)
    const created = r.host.recorded.workflowCreations.filter((c) => c.name === 'sync')
    expect(created).toHaveLength(1)

    const step = createFakeStep()
    await runSync(
      { payload: created[0]!.options?.params, instanceId: created[0]!.options?.id },
      step.step,
      r.host,
      r.deps,
    )
    expect(r.host.recorded.syncs.map((s) => [s.connection_id, s.outcome])).toEqual([['c1', { ok: true }]])
  })
})
