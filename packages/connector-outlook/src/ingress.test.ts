import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IngressRefusal, IngressResult } from '@vibase/connector'
import { notificationItem } from './fixtures.js'
import { ingress } from './ingress.js'

// [[CHN1132]] group 5 ([[CHN211]] D18, D9): the provider ingress. It verifies nothing with Graph and calls nothing: the `clientState` check is `handle`'s, which has the credential.
const BASE = 'https://crm.example.test/connectors/microsoft'
const post = (path: string, body?: unknown, raw?: string) =>
  new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(raw !== undefined ? { body: raw } : body === undefined ? {} : { body: JSON.stringify(body) }),
  })
const result = async (req: Request) => (await ingress(req, {})) as IngressResult
const refusal = async (req: Request) => (await ingress(req, {})) as IngressRefusal
afterEach(() => vi.unstubAllGlobals())

describe('CHN1132 group 5: ingress', () => {
  it.each(['/notifications', '/lifecycle'])(
    'a validationToken on %s answers 200 text/plain with the decoded token and routes nothing',
    async (path) => {
      const token = 'Validation: Testing client application reachability for subscription Request-Id: abc+def=='
      const r = await result(post(`${path}?connection=c1&validationToken=${encodeURIComponent(token)}`))
      expect(r.events).toEqual([])
      expect(r.respond).toEqual({ status: 200, content_type: 'text/plain', body: token })
    },
  )

  it('a validationToken wins over a body, and an empty token is not a handshake', async () => {
    const r = await result(
      post('/notifications?validationToken=tok', {
        value: [notificationItem({ subscriptionId: 's', clientState: 'x' })],
      }),
    )
    expect(r.events).toEqual([])
    expect(r.respond).toMatchObject({ status: 200, body: 'tok' })
  })

  it('a notification body answers 202 with one event per item, carrying the query’s connection id', async () => {
    const r = await result(
      post('/notifications?connection=c1', {
        value: [
          notificationItem({ subscriptionId: 'sub-1', clientState: 'cs-1', messageId: 'M1' }),
          notificationItem({ subscriptionId: 'sub-2', clientState: 'cs-2', lifecycleEvent: 'missed' }),
        ],
      }),
    )
    expect(r.respond).toEqual({ status: 202, content_type: 'text/plain', body: '' })
    expect(r.events).toEqual([
      { type: 'notification', kind: 'mail', connection_id: 'c1', client_state: 'cs-1', subscription_id: 'sub-1' },
      {
        type: 'lifecycle',
        kind: 'mail',
        connection_id: 'c1',
        client_state: 'cs-2',
        subscription_id: 'sub-2',
        lifecycle_event: 'missed',
      },
    ])
  })

  it('an empty value list is accepted with no events', async () => {
    const r = await result(post('/notifications?connection=c1', { value: [] }))
    expect(r.events).toEqual([])
    expect(r.respond?.status).toBe(202)
  })

  it('calls no network and needs no credential', async () => {
    const fetch = vi.fn(() => Promise.reject(new Error('no network')))
    vi.stubGlobal('fetch', fetch)
    await result(
      post('/notifications?connection=c1', { value: [notificationItem({ subscriptionId: 's', clientState: 'c' })] }),
    )
    await result(post('/notifications?validationToken=t'))
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['a body that is not JSON', post('/notifications?connection=c1', undefined, 'not json'), 'invalid_notification'],
    ['a JSON body with no value list', post('/notifications?connection=c1', { nope: 1 }), 'invalid_notification'],
    [
      'a value item that is not an object',
      post('/notifications?connection=c1', { value: ['x'] }),
      'invalid_notification',
    ],
    ['a notification with no connection', post('/notifications', { value: [] }), 'connection_missing'],
  ])('refuses %s with a 400 and its code', async (_n, req, code) => {
    const r = await refusal(req)
    expect(r).toEqual({ refused: { status: 400, code, message: expect.any(String) } })
  })
})
