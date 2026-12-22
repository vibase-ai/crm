// CHN1126 group 7 (D20, 1126.4): account health, read first by the sweep. A matrix: one row per account state.
import { afterEach, describe, expect, it } from 'vitest'
import { createFakeZernio, type FakeZernio } from './fake-zernio.js'
import { account } from './fixtures.js'
import { conv, messagesOf } from './history.js'
import { makeHost, sweep } from './workflow-kit.js'

let fake: FakeZernio | undefined
afterEach(() => {
  fake?.restore()
  fake = undefined
})
const DAY10 = Date.UTC(2026, 11, 10)
const world = (accountAnswer?: { status: number; body?: unknown }) => {
  fake = createFakeZernio({
    conversationList: [conv(0, new Date(DAY10).toISOString())],
    history: { 'conv-0': messagesOf(0, 2, DAY10) },
    ...(accountAnswer === undefined ? {} : { account: accountAnswer }),
  })
  fake.install()
  return fake
}
type Row = {
  name: string
  connection: 'active' | 'reauth_required' | 'suspended'
  answer?: { status: number; body?: unknown }
  statuses: Array<{ status: string; reason?: string }>
  captures: number
  listed: boolean
}
const rows: Row[] = [
  { name: 'healthy and active', connection: 'active', statuses: [], captures: 1, listed: true },
  {
    name: 'needsReconnection',
    connection: 'active',
    answer: { status: 200, body: account({ needsReconnection: true }) },
    statuses: [{ status: 'reauth_required', reason: 'zernio_account_needs_reconnection' }],
    captures: 0,
    listed: false,
  },
  {
    name: 'a status other than connected (disconnected)',
    connection: 'active',
    answer: { status: 200, body: account({ status: 'disconnected' }) },
    statuses: [{ status: 'reauth_required', reason: 'zernio_account_needs_reconnection' }],
    captures: 0,
    listed: false,
  },
  {
    name: 'a status other than connected (parked)',
    connection: 'active',
    answer: { status: 200, body: account({ status: 'parked' }) },
    statuses: [{ status: 'reauth_required', reason: 'zernio_account_needs_reconnection' }],
    captures: 0,
    listed: false,
  },
  {
    name: 'healthy and reauth_required: active again, then capture',
    connection: 'reauth_required',
    statuses: [{ status: 'active' }],
    captures: 1,
    listed: true,
  },
  {
    name: 'still unhealthy and already reauth_required: no second status',
    connection: 'reauth_required',
    answer: { status: 200, body: account({ needsReconnection: true }) },
    statuses: [],
    captures: 0,
    listed: false,
  },
  {
    name: 'the account is gone (404)',
    connection: 'active',
    answer: { status: 404 },
    statuses: [{ status: 'reauth_required', reason: 'zernio_account_not_found' }],
    captures: 0,
    listed: false,
  },
  {
    name: 'a suspended connection is never touched',
    connection: 'suspended',
    statuses: [],
    captures: 0,
    listed: false,
  },
]

describe('CHN1126 group 7: account health (D20)', () => {
  it.each(rows)('$name', async (row) => {
    const z = world(row.answer)
    const h = makeHost(row.connection)
    await sweep(h)
    expect(
      h.recorded.statuses.map(({ status, reason }) => ({ status, ...(reason === undefined ? {} : { reason }) })),
    ).toEqual(row.statuses)
    expect(h.recorded.captures.length).toBe(row.captures)
    expect(z.requests.some((r) => new URL(r.url).pathname === '/v2/conversations')).toBe(row.listed)
    if (row.connection === 'suspended') expect(z.requests).toEqual([])
  })
  it('reads the account first, at /v2/accounts/<id>', async () => {
    const z = world()
    await sweep(makeHost())
    expect(new URL(z.requests[0]!.url).pathname).toBe('/v2/accounts/66a1f0c2a4b9d3e8f1a2b3c4')
  })
})
