// CHN1126 group 8 (D20, 1126.3, 1126.6): a 401 on every call path sets reauth_required with the reason zernio_key_rejected, and the key is in no log line or reason. A matrix of paths.
import { createFakeHost, type SendInput } from '@vibase/connector'
import { afterEach, describe, expect, it, vi } from 'vitest'
import zernio from './index.js'
import { createFakeZernio, type FakeZernio } from './fake-zernio.js'
import {
  ACCOUNT_ID,
  API_KEY,
  OTHER_NUMBER,
  OWN_NUMBER,
  WEBHOOK_SECRET,
  conversation,
  envelope,
  message,
} from './fixtures.js'
import { conv, messagesOf } from './history.js'
import { HOUR_MS, MAX_WAIT_HOURS } from './step.js'
import { backfill, backfillChain, makeHost, sweep } from './workflow-kit.js'
import { ingress } from './ingress.js'
import { deliver } from './fixtures.js'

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
const REJECTED = { status: 401, body: { error: { code: 'invalid_credentials', message: `bad key ${API_KEY}` } } }
const DAY10 = Date.UTC(2026, 11, 10)
const KEY = { status: 'reauth_required', reason: 'zernio_key_rejected' }
const statuses = (h: ReturnType<typeof makeHost>) =>
  h.recorded.statuses.map(({ status, reason }) => ({ status, ...(reason === undefined ? {} : { reason }) }))

describe('CHN1126 group 8: a 401 on every call path (1126.6)', () => {
  it('backfill: a 401 at a page sets reauth_required, sleeps an hour, re-reads the account, and resumes at its cursor', async () => {
    const zz = z({
      conversationList: [conv(0)],
      history: { 'conv-0': messagesOf(0, 150) },
      intercept: (c) =>
        c.path === '/conversations/conv-0/messages' && c.query.get('cursor') === 'm100' && c.nth === 2
          ? REJECTED
          : undefined,
    })
    const h = makeHost()
    const { out, step } = await backfill(h)
    expect(statuses(h)).toEqual([KEY, { status: 'active' }])
    expect(step.sleeps()).toEqual([HOUR_MS])
    const cursors = zz.requests
      .filter((r) => r.url.includes('/conversations/conv-0/messages'))
      .map((r) => new URL(r.url).searchParams.get('cursor'))
    expect(cursors).toEqual([null, 'm100', 'm100'])
    expect(out).toMatchObject({ ended: 'done', captured: 150 })
  })
  it('backfill: a key that stays rejected ends after 7 days with one end line naming the connection id and counts only', async () => {
    z({
      conversationList: [conv(0)],
      history: { 'conv-0': messagesOf(0, 3) },
      intercept: (c) => (c.path !== '/messages' ? REJECTED : undefined),
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const h = makeHost()
    const instances = await backfillChain(h)
    const last = instances.at(-1)!
    expect(last.out.ended).toBe('gave_up')
    const slept = instances.flatMap((i) => i.step.sleeps())
    expect(slept.every((ms) => ms === HOUR_MS)).toBe(true)
    expect(slept).toHaveLength(MAX_WAIT_HOURS)
    expect(statuses(h)).toEqual([KEY])
    const lines = log.mock.calls.map((a) => String(a[0]))
    // CHN1152 D8/1152.20: the give-up is that instance end's one line, not a second.
    expect(lines.filter((l) => l.includes('gave_up'))).toEqual([
      expect.stringMatching(/^\[zernio-dms\] backfill gave_up \(connection c1\): captured 0, existing 0, skipped 0, /),
    ])
    expect(lines.filter((l) => l.includes('gave up'))).toEqual([])
    expect(JSON.stringify([lines, h.recorded.statuses])).not.toContain(API_KEY)
  })
  it('backfill: an account that needs reconnection at the start waits, then resumes once healthy', async () => {
    const needs = { status: 200, body: { id: ACCOUNT_ID, status: 'connected', needsReconnection: true } }
    z({
      conversationList: [conv(0)],
      history: { 'conv-0': messagesOf(0, 3) },
      intercept: (c) => (c.path === `/accounts/${ACCOUNT_ID}` && c.nth === 1 ? needs : undefined),
    })
    const h = makeHost()
    const { out, step } = await backfill(h)
    expect(statuses(h)).toEqual([
      { status: 'reauth_required', reason: 'zernio_account_needs_reconnection' },
      { status: 'active' },
    ])
    expect(step.sleeps()).toEqual([HOUR_MS])
    expect(out).toMatchObject({ ended: 'done', captured: 3 })
  })
  it('sweep: a 401 on the account read', async () => {
    const zz = z({ account: REJECTED })
    const h = makeHost()
    const { out } = await sweep(h)
    expect(statuses(h)).toEqual([KEY])
    expect(out.ended).toBe('rejected')
    expect(zz.requests.some((r) => r.url.includes('/v2/conversations'))).toBe(false)
  })
  it('sweep: a 401 on the conversation list', async () => {
    z({
      conversationList: [conv(0, new Date(DAY10).toISOString())],
      intercept: (c) => (c.path === '/conversations' ? REJECTED : undefined),
    })
    const h = makeHost()
    const { out } = await sweep(h)
    expect(statuses(h)).toEqual([KEY])
    expect(out.ended).toBe('rejected')
  })
  it('handle: a 401 reading back a cut message sets reauth_required and drops the delivery, with no throw', async () => {
    z({ intercept: (c) => (c.path.endsWith('/messages') ? REJECTED : undefined) })
    const h = makeHost()
    const cut = {
      id: message().id,
      type: 'message',
      conversationId: message().conversationId,
      accountId: ACCOUNT_ID,
      platform: 'whatsapp',
    }
    const answer = await ingress(
      await deliver(JSON.stringify(envelope({ object: cut, extra: { dataTruncated: true } }))),
      { webhook_secret: WEBHOOK_SECRET },
    )
    vi.spyOn(console, 'log').mockImplementation(() => {})
    for (const e of (answer as { events: never[] }).events) await expect(zernio.handle!(e, h)).resolves.toBeUndefined()
    expect(statuses(h)).toEqual([KEY])
    expect(h.recorded.captures).toEqual([])
  })
  it('handle: a 401 on an attachment fetch sets reauth_required and drops the delivery, with no throw', async () => {
    z({ media: { '/api/v1/whatsapp/media/m1': [401, '', 'text/plain'] } })
    const h = makeHost()
    const body = envelope({
      object: message({ attachments: [{ type: 'image', url: '/api/v1/whatsapp/media/m1', mimeType: 'image/jpeg' }] }),
      conversation: conversation(),
    })
    const answer = await ingress(await deliver(JSON.stringify(body)), { webhook_secret: WEBHOOK_SECRET })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    for (const e of (answer as { events: never[] }).events) await expect(zernio.handle!(e, h)).resolves.toBeUndefined()
    expect(statuses(h)).toEqual([KEY])
    expect(h.recorded.captures).toEqual([])
  })
  it('send: a 401 is the reauth_required outcome and also sets reauth_required', async () => {
    z({ sends: [REJECTED] })
    const h = createFakeHost({
      connections: [{ id: 'c1', account_id: ACCOUNT_ID, capabilities: ['capture', 'send'], address: OWN_NUMBER }],
      settings: { api_key: API_KEY, webhook_secret: WEBHOOK_SECRET },
      channels: ['whatsapp'],
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const input: SendInput = {
      connection_id: 'c1',
      channel: 'whatsapp',
      client_ref: 'r',
      post: {
        from: OWN_NUMBER,
        to: [OTHER_NUMBER],
        cc: [],
        bcc: [],
        subject: '',
        text: 'hi',
        client_ref: 'r',
        provider_thread_id: 'conv-0',
        provider_anchor_id: null,
      },
    }
    expect(await zernio.send!(input, h)).toMatchObject({ kind: 'not_sent', code: 'reauth_required' })
    expect(h.recorded.statuses).toEqual([
      { connection_id: 'c1', status: 'reauth_required', reason: 'zernio_key_rejected' },
    ])
  })
})

describe('CHN1126 review round 1: a 404 and an outage do not end the walk (1126.16, 1126.17)', () => {
  const NOT_FOUND = { status: 404, body: { error: { code: 'not_found' } } }
  const DOWN = { status: 503, body: { error: { code: 'unavailable' } } }
  const NOT_FOUND_KEY = { status: 'reauth_required', reason: 'zernio_account_not_found' }
  const world = (intercept: NonNullable<Parameters<typeof createFakeZernio>[0]>['intercept']) =>
    z({
      conversationList: [
        conv(0, new Date(DAY10).toISOString()),
        conv(1, new Date(DAY10).toISOString()),
        conv(2, new Date(DAY10).toISOString()),
      ],
      history: {
        'conv-0': messagesOf(0, 2, DAY10),
        'conv-1': messagesOf(1, 2, DAY10),
        'conv-2': messagesOf(2, 2, DAY10),
      },
      intercept,
    })

  it('backfill: a conversation whose messages answer 404 is skipped and counted, and the rest is captured', async () => {
    world((c) => (c.path === '/conversations/conv-1/messages' ? NOT_FOUND : undefined))
    const h = makeHost()
    const { out } = await backfill(h)
    expect(out).toMatchObject({ ended: 'done', captured: 4, skipped: { conversation_not_found: 1 } })
    expect(statuses(h)).toEqual([])
  })
  it('backfill: a 404 on the conversation list is the account 404: reauth_required, an hour, then on', async () => {
    world((c) => (c.path === '/conversations' && c.nth === 1 ? NOT_FOUND : undefined))
    const h = makeHost()
    const { out, step } = await backfill(h)
    expect(statuses(h)).toEqual([NOT_FOUND_KEY, { status: 'active' }])
    expect(step.sleeps()).toEqual([HOUR_MS])
    expect(out).toMatchObject({ ended: 'done', captured: 6 })
  })
  it('sweep: a conversation 404 is skipped and counted; a list 404 ends the run rejected with reauth_required', async () => {
    world((c) => (c.path === '/conversations/conv-1/messages' ? NOT_FOUND : undefined))
    const a = makeHost()
    expect((await sweep(a)).out).toMatchObject({ ended: 'done', captured: 4, skipped: { conversation_not_found: 1 } })
    fake?.restore()
    world((c) => (c.path === '/conversations' ? NOT_FOUND : undefined))
    const b = makeHost()
    expect((await sweep(b)).out.ended).toBe('rejected')
    expect(statuses(b)).toEqual([NOT_FOUND_KEY])
  })
  it('backfill: an outage that outlasts a page step waits an hour and resumes at its cursor, with no status change', async () => {
    const zz = z({
      conversationList: [conv(0)],
      history: { 'conv-0': messagesOf(0, 150) },
      intercept: (c) =>
        c.path === '/conversations/conv-0/messages' && c.query.get('cursor') === 'm100' && c.nth === 2
          ? DOWN
          : undefined,
    })
    const h = makeHost()
    const { out, step } = await backfill(h)
    expect(step.sleeps()).toEqual([HOUR_MS])
    expect(statuses(h)).toEqual([])
    const cursors = zz.requests
      .filter((r) => r.url.includes('/conversations/conv-0/messages'))
      .map((r) => new URL(r.url).searchParams.get('cursor'))
    expect(cursors).toEqual([null, 'm100', 'm100'])
    expect(out).toMatchObject({ ended: 'done', captured: 150 })
  })
  it('backfill: an outage that never ends gives up after 7 days of hourly waits', async () => {
    z({
      conversationList: [conv(0)],
      history: { 'conv-0': messagesOf(0, 3) },
      intercept: (c) => (c.path !== '/messages' ? DOWN : undefined),
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const instances = await backfillChain(makeHost())
    expect(instances.at(-1)!.out.ended).toBe('gave_up')
    expect(instances.flatMap((i) => i.step.sleeps())).toHaveLength(MAX_WAIT_HOURS)
  })
  it('sweep: an outage on the account read or the list ends the run unavailable without throwing', async () => {
    z({
      conversationList: [conv(0, new Date(DAY10).toISOString())],
      intercept: (c) => (c.path === '/conversations' ? DOWN : undefined),
    })
    expect((await sweep(makeHost())).out.ended).toBe('unavailable')
    fake?.restore()
    z({ account: DOWN })
    expect((await sweep(makeHost())).out.ended).toBe('unavailable')
  })
})
