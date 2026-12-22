import { describe, expect, it } from 'vitest'
import { createFakeHost } from '@vibase/connector'
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, createFakeMicrosoft, type FakeAccount } from './fake-microsoft.js'
import { GraphError, createGraph } from './graph.js'

// [[CHN1131]] group 8 ([[CHN211]] D15): Graph tokens by refresh, cached per isolate by connection, the refresh token kept sliding by one write a day at most, and a dead grant told from a busy Microsoft. The sync and maintain Workflows (#1132) are its callers; the
// fake Microsoft answers the documented shapes of `fixtures.ts`.
const T0 = Date.parse('2026-12-22T10:00:00.000Z')
const HOUR = 3_600_000
const ANN: FakeAccount = { id: 'ann-id', mail: 'ann@contoso.com', userPrincipalName: 'ann@contoso.com' }
const BOB: FakeAccount = { id: 'bob-id', mail: 'bob@contoso.com', userPrincipalName: 'bob@contoso.com' }
const PATH = '/me/mailFolders/inbox'

function rig(o: { refreshedAgoMs?: number } = {}) {
  const ms = createFakeMicrosoft()
  const clock = { now: T0 }
  const credential = (account: FakeAccount, agoMs = o.refreshedAgoMs ?? 0) => ({
    refresh_token: ms.issueRefreshToken(account),
    client_state: 'cs-' + account.id,
    refreshed_at: new Date(T0 - agoMs).toISOString(),
  })
  const host = createFakeHost({
    connections: [
      { id: 'c1', capabilities: ['capture'] },
      { id: 'c2', capabilities: ['capture'] },
    ],
    settings: { client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET },
    credentials: { c1: credential(ANN), c2: credential(BOB) },
  })
  const graph = createGraph({ fetch: ms.fetch, now: () => clock.now })
  const refreshes = () => ms.tokenCalls.filter((c) => c.form.grant_type === 'refresh_token').length
  return { ms, host, graph, clock, refreshes, credential }
}
const caught = async (p: Promise<unknown>): Promise<GraphError> => {
  try {
    await p
  } catch (err) {
    if (err instanceof GraphError) return err
    throw err
  }
  throw new Error('no GraphError')
}

describe('CHN1131 group 8: tokens', () => {
  it('two calls inside the expiry make one refresh, with the stored secret at the stored tenant', async () => {
    const { graph, host, refreshes, ms } = rig()
    expect((await graph.request(host, 'c1', PATH)).status).toBe(200)
    expect((await graph.request(host, 'c1', PATH)).status).toBe(200)
    expect(refreshes()).toBe(1)
    expect(ms.tokenCalls[0]).toMatchObject({
      tenant: 'common',
      form: { grant_type: 'refresh_token', client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET },
    })
    expect(ms.graphCalls).toHaveLength(2)
    expect(ms.graphCalls[0]!.authorization).toBe(ms.graphCalls[1]!.authorization)
  })

  it('another connection refreshes on its own and gets its own token', async () => {
    const { graph, host, refreshes, ms } = rig()
    await graph.request(host, 'c1', PATH)
    await graph.request(host, 'c2', PATH)
    await graph.request(host, 'c2', PATH)
    expect(refreshes()).toBe(2)
    expect(ms.graphCalls[0]!.authorization).not.toBe(ms.graphCalls[1]!.authorization)
  })

  it('a minute before expiry the next call refreshes again (and not before)', async () => {
    const { graph, host, refreshes, clock } = rig()
    await graph.request(host, 'c1', PATH)
    clock.now = T0 + (3599 - 61) * 1000
    await graph.request(host, 'c1', PATH)
    expect(refreshes()).toBe(1)
    clock.now = T0 + (3599 - 59) * 1000
    await graph.request(host, 'c1', PATH)
    expect(refreshes()).toBe(2)
  })

  it('stores the rotated refresh token when the stored one is over 24 hours old, keeping client_state and moving refreshed_at', async () => {
    const { graph, host, ms } = rig({ refreshedAgoMs: 25 * HOUR })
    const before = (await host.credentials('c1')) as Record<string, string>
    await graph.request(host, 'c1', PATH)
    expect(host.recorded.storedCredentials).toHaveLength(1)
    const stored = host.recorded.storedCredentials[0]!
    expect(stored.connection_id).toBe('c1')
    expect(stored.credential).toEqual({
      refresh_token: ms.lastRefreshToken,
      client_state: before.client_state,
      refreshed_at: new Date(T0).toISOString(),
    })
    expect(ms.lastRefreshToken).not.toBe(before.refresh_token)
  })

  it('does not store it when the stored one is younger than 24 hours: one write a day at most', async () => {
    const { graph, host, clock, refreshes } = rig({ refreshedAgoMs: 23 * HOUR })
    await graph.request(host, 'c1', PATH)
    expect(host.recorded.storedCredentials).toEqual([])
    clock.now = T0 + 2 * HOUR
    await graph.request(host, 'c1', PATH)
    expect(refreshes()).toBe(2)
    // 23 hours then 25 hours old: the second refresh is the one that writes.
    expect(host.recorded.storedCredentials).toHaveLength(1)
    clock.now = T0 + 4 * HOUR
    await graph.request(host, 'c1', PATH)
    expect(refreshes()).toBe(3)
    expect(host.recorded.storedCredentials).toHaveLength(1)
  })

  it('a fresh credential is never rewritten on a refresh', async () => {
    const { graph, host } = rig({ refreshedAgoMs: 0 })
    await graph.request(host, 'c1', PATH)
    expect(host.recorded.storedCredentials).toEqual([])
  })
})

describe('CHN1131 group 8: health', () => {
  const reauth = (host: ReturnType<typeof rig>['host'], reason: string) =>
    expect(host.recorded.statuses).toEqual([{ connection_id: 'c1', status: 'reauth_required', reason }])

  it.each([
    ['invalid_grant', undefined],
    ['interaction_required', 'basic_action'],
  ])('%s on refresh sets reauth_required with microsoft_grant_invalid', async (error, suberror) => {
    const { graph, host, ms } = rig()
    ms.refreshFailures.push({ error, ...(suberror ? { suberror } : {}) })
    const err = await caught(graph.request(host, 'c1', PATH))
    expect(err.code).toBe('microsoft_grant_invalid')
    reauth(host, 'microsoft_grant_invalid')
    expect(ms.graphCalls).toEqual([])
  })

  it('a Graph 401 after a fresh token sets reauth_required with microsoft_grant_invalid, after one refresh', async () => {
    const { graph, host, ms, refreshes } = rig()
    ms.graphOverrides.set(PATH, { status: 401, code: 'InvalidAuthenticationToken' })
    expect((await caught(graph.request(host, 'c1', PATH))).code).toBe('microsoft_grant_invalid')
    reauth(host, 'microsoft_grant_invalid')
    expect(refreshes()).toBe(1)
  })

  it('a 403 ErrorAccessDenied sets reauth_required with microsoft_consent_revoked', async () => {
    const { graph, host, ms } = rig()
    ms.graphOverrides.set(PATH, { status: 403, code: 'ErrorAccessDenied' })
    expect((await caught(graph.request(host, 'c1', PATH))).code).toBe('microsoft_consent_revoked')
    reauth(host, 'microsoft_consent_revoked')
  })

  it('a 403 with another code is the caller’s to read: the response, no status change', async () => {
    const { graph, host, ms } = rig()
    ms.graphOverrides.set(PATH, { status: 403, code: 'ErrorSendAsDenied' })
    expect((await graph.request(host, 'c1', PATH)).status).toBe(403)
    expect(host.recorded.statuses).toEqual([])
  })

  it('a 401 on a cached token refreshes once and retries before deciding: a revoked access token alone is no verdict', async () => {
    const { graph, host, ms, refreshes } = rig()
    await graph.request(host, 'c1', PATH)
    ms.revokeAllAccess()
    expect((await graph.request(host, 'c1', PATH)).status).toBe(200)
    expect(refreshes()).toBe(2)
    expect(host.recorded.statuses).toEqual([])
  })

  it('a 401 that survives the one refresh and retry is the verdict, after exactly two refreshes in all', async () => {
    const { graph, host, ms, refreshes } = rig()
    await graph.request(host, 'c1', PATH)
    ms.graphOverrides.set(PATH, { status: 401, code: 'InvalidAuthenticationToken' })
    expect((await caught(graph.request(host, 'c1', PATH))).code).toBe('microsoft_grant_invalid')
    expect(refreshes()).toBe(2)
    reauth(host, 'microsoft_grant_invalid')
  })

  it('429 and 5xx from Graph are returned as they are and change no status', async () => {
    for (const status of [429, 500, 503]) {
      const { graph, host, ms } = rig()
      ms.graphOverrides.set(PATH, { status, code: 'TooManyRequests', headers: { 'retry-after': '7' } })
      const res = await graph.request(host, 'c1', PATH)
      expect(res.status).toBe(status)
      expect(res.headers.get('retry-after')).toBe('7')
      expect(host.recorded.statuses).toEqual([])
    }
  })

  it('429 and 5xx from the token endpoint are microsoft_unavailable and change no status', async () => {
    for (const status of [429, 500, 503]) {
      const { graph, host, ms } = rig()
      ms.refreshFailures.push({ status })
      const err = await caught(graph.request(host, 'c1', PATH))
      expect([err.code, err.status]).toEqual(['microsoft_unavailable', status])
      expect(host.recorded.statuses).toEqual([])
    }
  })

  it('a refused client (invalid_client: the instance settings are wrong) is not the grant’s fault: no status change', async () => {
    const { graph, host, ms } = rig()
    ms.refreshFailures.push({ error: 'invalid_client' })
    expect((await caught(graph.request(host, 'c1', PATH))).code).toBe('microsoft_unavailable')
    expect(host.recorded.statuses).toEqual([])
  })

  it('a connection of another connector is refused by the host, as for every host call', async () => {
    const { graph, host } = rig()
    await expect(graph.request(host, 'nope', PATH)).rejects.toMatchObject({ code: 'connection_not_found' })
  })
})
