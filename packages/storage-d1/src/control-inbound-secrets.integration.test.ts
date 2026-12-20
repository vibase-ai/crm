import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { inboundSecretStore, openControlDb } from './control-store.js'
import { openLocalD1, type LocalD1 } from './test/index.js'

// [[API1095]] group 2 (D5): the inbound endpoint secret port on a real control-plane D1 (Miniflare). `control_audit` refuses DELETE, so nothing is emptied between tests: every test makes its own endpoint ids.
const ACTOR = '0190b2c4-0000-7000-8000-00000000b001'
const NOW = '2026-12-10T10:00:00.000Z'
const HOUR = 3_600_000
const plus = (iso: string, ms: number) => new Date(new Date(iso).getTime() + ms).toISOString()
let local: LocalD1
let control: D1Like
beforeAll(async () => {
  local = await openLocalD1(['C'], { control: ['C'] })
  control = local.bindings.C!
})
afterAll(() => local.dispose())

let n = 0
const nextId = () => `0190b2c4-0000-7000-8000-${(++n).toString(16).padStart(12, '0')}`
/** A handle that counts the statements prepared through it (one per query; a batch's statements each count). */
function counted(d1: D1Like): { d1: D1Like; calls: () => number } {
  let calls = 0
  const wrapped: D1Like = {
    prepare: (q: string) => {
      calls++
      return d1.prepare(q)
    },
    batch: (s: any) => d1.batch(s),
    ...({} as object),
  } as D1Like
  return { d1: wrapped, calls: () => calls }
}
const store = (d1: D1Like = control) => inboundSecretStore(openControlDb(d1))
const rows = async (text: string, ...binds: unknown[]) =>
  ((
    await control
      .prepare(text)
      .bind(...binds)
      .all()
  ).results ?? []) as Array<Record<string, any>>
const write = (endpointId: string, over: Record<string, unknown> = {}) => ({
  endpointId,
  secretId: nextId(),
  auditId: nextId(),
  actorId: ACTOR,
  sealed: `sealed-${n}`,
  keyVersion: 1,
  now: NOW,
  action: 'inbound_endpoint.secret_set' as const,
  ...over,
})

describe('the port writes (D5)', () => {
  it('one write lands one secret row and one control_audit row naming the endpoint and the secret row, never the sealed text', async () => {
    const endpoint = nextId()
    const w = write(endpoint, { action: 'inbound_endpoint.secret_rotated', sealed: 'SEALED-TEXT-1' })
    await store().write(w)
    expect(
      await rows(
        'select id, endpoint_id, sealed, key_version, created_by, created_at from inbound_endpoint_secrets where endpoint_id = ?',
        endpoint,
      ),
    ).toEqual([
      {
        id: w.secretId,
        endpoint_id: endpoint,
        sealed: 'SEALED-TEXT-1',
        key_version: 1,
        created_by: ACTOR,
        created_at: NOW,
      },
    ])
    const audit = await rows('select * from control_audit where target_id = ?', endpoint)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      id: w.auditId,
      actor_id: ACTOR,
      at: NOW,
      action: 'inbound_endpoint.secret_rotated',
      target_type: 'inbound_endpoint',
    })
    expect(JSON.parse(audit[0]!.detail)).toEqual({ secret_id: w.secretId })
    expect(JSON.stringify(audit)).not.toContain('SEALED-TEXT-1')
  })

  it('a refused write leaves neither row (the batch is one unit): a key version of 0 is a CHECK failure', async () => {
    const endpoint = nextId()
    const w = write(endpoint, { keyVersion: 0 })
    await expect(store().write(w)).rejects.toThrow()
    expect(await rows('select id from inbound_endpoint_secrets where endpoint_id = ?', endpoint)).toEqual([])
    expect(await rows('select id from control_audit where target_id = ?', endpoint)).toEqual([])
  })
})

describe('secret_set_at for a page of endpoints is one query (D5)', () => {
  it('the newest created_at of each endpoint, null (absent) for one with none, in a single prepared statement for any page size', async () => {
    const [a, b, c, none] = [nextId(), nextId(), nextId(), nextId()]
    await store().write(write(a, { now: plus(NOW, 1) }))
    await store().write(write(a, { now: plus(NOW, 5 * HOUR) }))
    await store().write(write(b, { now: plus(NOW, 2) }))
    await store().write(write(c, { now: plus(NOW, 3) }))
    const probe = counted(control)
    const got = await store(probe.d1).setAt({ endpointIds: [a, b, c, none] })
    expect(got).toEqual({ [a]: plus(NOW, 5 * HOUR), [b]: plus(NOW, 2), [c]: plus(NOW, 3) })
    expect(probe.calls()).toBe(1)
    expect(await store().setAt({ endpointIds: [] })).toEqual({})
    expect(await store().setAt({ endpointIds: [none] })).toEqual({})
  })
})

describe('the verification pair (D5)', () => {
  const pair = async (endpoint: string, at: string) =>
    (await store().verification({ endpointId: endpoint, now: at })).map((r) => r.sealed)

  it('is [newest] alone with one row, [newest, previous] within 24 hours of the newest, [newest] after, and empty with no row', async () => {
    const endpoint = nextId()
    expect(await pair(endpoint, NOW)).toEqual([])
    await store().write(write(endpoint, { sealed: 'one', now: NOW }))
    expect(await pair(endpoint, plus(NOW, 100 * HOUR))).toEqual(['one'])
    await store().write(write(endpoint, { sealed: 'two', now: plus(NOW, HOUR) }))
    // within 24h of the newest's created_at: the one before it still verifies
    expect(await pair(endpoint, plus(NOW, HOUR))).toEqual(['two', 'one'])
    expect(await pair(endpoint, plus(NOW, HOUR + 24 * HOUR - 1))).toEqual(['two', 'one'])
    // after the overlap: the newest alone
    expect(await pair(endpoint, plus(NOW, HOUR + 24 * HOUR + 1))).toEqual(['two'])
    // a third secret: the pair is the third and the second, never the first
    await store().write(write(endpoint, { sealed: 'three', now: plus(NOW, 2 * HOUR) }))
    expect(await pair(endpoint, plus(NOW, 2 * HOUR))).toEqual(['three', 'two'])
  })

  it('carries the key version and created_at of each row, and the newest read answers the newest row', async () => {
    const endpoint = nextId()
    await store().write(write(endpoint, { sealed: 'one', keyVersion: 2, now: NOW }))
    await store().write(write(endpoint, { sealed: 'two', keyVersion: 3, now: plus(NOW, HOUR) }))
    expect(await store().verification({ endpointId: endpoint, now: plus(NOW, HOUR) })).toEqual([
      { sealed: 'two', keyVersion: 3, createdAt: plus(NOW, HOUR) },
      { sealed: 'one', keyVersion: 2, createdAt: NOW },
    ])
    expect(await store().newest({ endpointId: endpoint })).toEqual({
      sealed: 'two',
      keyVersion: 3,
      createdAt: plus(NOW, HOUR),
    })
    expect(await store().newest({ endpointId: nextId() })).toBeNull()
  })
})
