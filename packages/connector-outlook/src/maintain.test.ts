import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeStep } from './fake-step.js'
import { createGraph } from './graph.js'
import { runMaintain } from './maintain.js'
import { ANN, CLIENT_STATE, DAY, MINUTE, NOTIFICATION_URL, T0, rig, resetMessages, type Rig } from './rig.js'

// [[CHN1132]] group 7 ([[CHN211]] D19, planner decision 2): `maintain` keeps the two subscriptions of one connection alive from Graph's own list.
beforeEach(() => resetMessages())
const URL_C1 = `${NOTIFICATION_URL}?connection=c1`
const INBOX = "/me/mailFolders('inbox')/messages"
const SENT = "/me/mailFolders('sentitems')/messages"
const EXPIRY = (at = T0) => new Date(at + 10_000 * MINUTE).toISOString()

const maintain = async (r: Rig, payload: unknown = { connection_id: 'c1' }) => {
  const step = createFakeStep()
  const out = await runMaintain({ payload, instanceId: 'c1-maintain-1' }, step.step, r.host, r.deps)
  return { out, step }
}
const ours = (over: Record<string, unknown> = {}) => ({
  changeType: 'created',
  notificationUrl: URL_C1,
  lifecycleNotificationUrl: URL_C1,
  clientState: CLIENT_STATE,
  expirationDateTime: new Date(T0 + 9 * DAY).toISOString(),
  ...over,
})
const subs = (r: Rig) => r.mailbox.subscriptions(ANN.id)

describe('CHN1132 group 7: maintain', () => {
  it('with the two subscriptions missing it creates both, with the credential’s state, the derived URLs and 10,000 minutes', async () => {
    const r = rig()
    const { out } = await maintain(r)
    expect(out).toMatchObject({ ended: 'done', created: 2, renewed: 0, deleted: 0 })
    expect(
      subs(r)
        .map((s) => s.resource)
        .sort(),
    ).toEqual([INBOX, SENT].sort())
    for (const s of subs(r))
      expect(s).toMatchObject({
        changeType: 'created',
        notificationUrl: URL_C1,
        lifecycleNotificationUrl: URL_C1,
        clientState: CLIENT_STATE,
        expirationDateTime: EXPIRY(),
      })
    const posts = r.ms.graphCalls.filter((c) => c.method === 'POST')
    expect(posts).toHaveLength(2)
    expect(posts.every((c) => /IdType="ImmutableId"/.test(c.prefer ?? ''))).toBe(true)
  })

  it('renews only ours expiring within three days, to 10,000 minutes', async () => {
    const r = rig()
    const soon = r.mailbox.seedSubscription(ANN.id, {
      ...ours(),
      resource: INBOX,
      expirationDateTime: new Date(T0 + 2 * DAY).toISOString(),
    })
    const later = r.mailbox.seedSubscription(ANN.id, {
      ...ours(),
      resource: SENT,
      expirationDateTime: new Date(T0 + 4 * DAY).toISOString(),
    })
    const { out } = await maintain(r)
    expect(out).toMatchObject({ created: 0, renewed: 1, deleted: 0 })
    expect(subs(r).find((s) => s.id === soon.id)!.expirationDateTime).toBe(EXPIRY())
    expect(subs(r).find((s) => s.id === later.id)!.expirationDateTime).toBe(new Date(T0 + 4 * DAY).toISOString())
    expect(r.ms.graphCalls.filter((c) => c.method === 'PATCH').map((c) => c.path)).toEqual([
      `/subscriptions/${soon.id}`,
    ])
  })

  it('deletes a duplicate of ours for this connection and never touches another connection’s, another URL’s or another resource’s', async () => {
    const r = rig()
    const keep = r.mailbox.seedSubscription(ANN.id, { ...ours(), resource: INBOX })
    const dup = r.mailbox.seedSubscription(ANN.id, {
      ...ours(),
      resource: "me/mailFolders('Inbox')/messages",
      changeType: 'created,updated',
      expirationDateTime: new Date(T0 + 8 * DAY).toISOString(),
    })
    r.mailbox.seedSubscription(ANN.id, { ...ours(), resource: SENT })
    const other = [
      r.mailbox.seedSubscription(ANN.id, {
        ...ours(),
        resource: INBOX,
        changeType: 'updated',
        notificationUrl: `${NOTIFICATION_URL}?connection=c2`,
      }),
      r.mailbox.seedSubscription(ANN.id, {
        ...ours(),
        resource: INBOX,
        changeType: 'deleted',
        notificationUrl: 'https://other.example/hook',
      }),
      r.mailbox.seedSubscription(ANN.id, {
        ...ours(),
        resource: '/me/events',
        notificationUrl: URL_C1.replace('microsoft', 'other'),
      }),
    ]
    const before = subs(r).length
    const { out } = await maintain(r)
    expect(out).toMatchObject({ created: 0, deleted: 1 })
    expect(subs(r)).toHaveLength(before - 1)
    expect(subs(r).some((s) => s.id === dup.id)).toBe(false)
    expect(subs(r).some((s) => s.id === keep.id)).toBe(true)
    for (const o of other) expect(subs(r).some((s) => s.id === o.id)).toBe(true)
    expect(r.ms.graphCalls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      `/subscriptions/${dup.id}`,
    ])
  })

  it('checks the connection first: gone, not active or without capture is no Graph call', async () => {
    for (const connections of [
      [],
      [{ id: 'c1', capabilities: ['capture'] as const, status: 'reauth_required' as const }],
      [{ id: 'c1', capabilities: ['send'] as const }],
    ]) {
      const r = rig({ connections: connections as never })
      const { out } = await maintain(r)
      expect(out.ended).toBe('gone')
      expect(r.ms.graphCalls).toEqual([])
      expect(r.ms.tokenCalls).toEqual([])
    }
  })

  it('params with no connection id throw by name', async () => {
    await expect(maintain(rig(), {})).rejects.toMatchObject({ name: 'OutlookWorkflowParamsError' })
  })

  it('a credential with no notification_url ends the run without a subscription call, naming the connection in one log line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const r = rig({ credential: { notification_url: undefined } })
    const { out } = await maintain(r)
    expect(out.ended).toBe('no_notification_url')
    expect(r.ms.graphCalls.filter((c) => c.path.startsWith('/subscriptions'))).toEqual([])
    expect(log.mock.calls.flat().join(' ')).toContain('c1')
    log.mockRestore()
  })

  it('a dead grant (401) ends the run quietly', async () => {
    const r = rig()
    r.mailbox.fail(/^GET \/subscriptions/, { status: 401, code: 'InvalidAuthenticationToken' })
    const { out } = await maintain(r)
    expect(out.ended).toBe('stopped')
    expect(r.host.recorded.statuses).toEqual([
      { connection_id: 'c1', status: 'reauth_required', reason: 'microsoft_grant_invalid' },
    ])
  })

  it('a token rotation keeps the notification_url (and the client_state) in the stored credential', async () => {
    const r = rig({ credential: { refreshed_at: new Date(T0 - 25 * 3_600_000).toISOString() } })
    const graph = createGraph({ fetch: r.ms.fetch, now: () => r.clock.now })
    await graph.request(r.host, 'c1', '/me')
    expect(r.host.recorded.storedCredentials).toHaveLength(1)
    expect(r.host.recorded.storedCredentials[0]!.credential).toMatchObject({
      notification_url: NOTIFICATION_URL,
      client_state: CLIENT_STATE,
    })
  })
})
