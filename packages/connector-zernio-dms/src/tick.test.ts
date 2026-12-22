// CHN1126 group 5 (D19, invariant 11, 1126.4): the hourly tick only dispatches.
import { createFakeHost, type ConnectorHost } from '@vibase/connector'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zernio from './index.js'
import { createFakeZernio, type FakeZernio } from './fake-zernio.js'
import { ACCOUNT_ID, OWN_NUMBER } from './fixtures.js'

let fake: FakeZernio
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'))
  fake = createFakeZernio()
  fake.install()
})
afterEach(() => {
  fake.restore()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const HOUR = Math.floor(Date.parse('2026-12-10T12:00:00.000Z') / 3_600_000)
const c = (
  id: string,
  status: 'active' | 'reauth_required' | 'suspended',
  capabilities: Array<'capture' | 'send'>,
) => ({
  id,
  account_id: ACCOUNT_ID,
  address: OWN_NUMBER,
  status,
  capabilities,
})
const host = () =>
  createFakeHost({
    connections: [
      c('a', 'active', ['capture', 'send']),
      c('b', 'reauth_required', ['capture']),
      c('s', 'suspended', ['capture']),
      c('o', 'active', ['send']),
    ],
    workflows: ['backfill', 'sweep'],
    channels: ['whatsapp'],
  })

describe('CHN1126 group 5: the tick only dispatches', () => {
  it('runs hourly', () => expect(zernio.tick!.every_minutes).toBe(60))
  it('starts one sweep per connection with capture that is active or reauth_required, id <connection id>-<epoch hour>', async () => {
    const h = host()
    await zernio.tick!.run(h)
    expect(h.recorded.workflowCreations).toEqual([
      { name: 'sweep', options: { id: `a-${HOUR}`, params: { connection_id: 'a' } } },
      { name: 'sweep', options: { id: `b-${HOUR}`, params: { connection_id: 'b' } } },
    ])
  })
  it('makes no Zernio request', async () => {
    await zernio.tick!.run(host())
    expect(fake.requests).toEqual([])
  })
  it('one connection’s refused create does not stop the next, and the tick does not throw', async () => {
    const h = host()
    const tried: string[] = []
    const refusing = {
      ...h,
      connections: () => h.connections(),
      workflow: () => ({
        create: async (o?: { id?: string }) => {
          tried.push(o!.id!)
          if (o!.id === `a-${HOUR}`) throw new Error('already_exists')
          return {}
        },
        get: async () => ({}),
      }),
    } as ConnectorHost
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(zernio.tick!.run(refusing)).resolves.toBeUndefined()
    expect(tried).toEqual([`a-${HOUR}`, `b-${HOUR}`])
  })
})
