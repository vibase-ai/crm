import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeHost, type ConnectorHost } from '@vibase/connector'
import { handle } from './handle.js'
import { CLIENT_STATE, MINUTE, T0, rig } from './rig.js'

// [[CHN1132]] group 6 ([[CHN211]] D18, planner decision 6): `handle`, the notifications' only consumer: it checks the `clientState` against the credential's and starts a coalesced run.
const NOW = Math.floor(T0 / MINUTE) * MINUTE
const MINUTE_NO = Math.floor(NOW / MINUTE)
const event = (o: Record<string, unknown> = {}) => ({
  type: 'notification',
  kind: 'mail',
  connection_id: 'c1',
  client_state: CLIENT_STATE,
  subscription_id: 'sub-1',
  ...o,
})
const deps = { now: () => NOW + 17_000 }
let logs: string[]
beforeEach(() => {
  logs = []
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')))
  vi.spyOn(console, 'error').mockImplementation((...a) => void logs.push(a.join(' ')))
})
afterEach(() => vi.restoreAllMocks())

describe('CHN1132 group 6: handle', () => {
  it('a matching client_state starts sync as <connection id>-<epoch minute>', async () => {
    const { host } = rig()
    await handle(event(), host, deps)
    expect(host.recorded.workflowCreations).toEqual([
      { name: 'sync', options: { id: `c1-${MINUTE_NO}`, params: { connection_id: 'c1' } } },
    ])
  })

  it.each([
    ['a wrong value', 'not-the-state'],
    ['one that differs in the last character', `${CLIENT_STATE.slice(0, -1)}X`],
    ['a shorter one', 'x'],
    ['an empty one', ''],
  ])('a mismatch (%s) is dropped and logged without either value', async (_n, wrong) => {
    const { host } = rig()
    await handle(event({ client_state: wrong }), host, deps)
    expect(host.recorded.workflowCreations).toEqual([])
    expect(logs.join('\n')).toMatch(/c1/)
    expect(logs.join('\n')).not.toContain(CLIENT_STATE)
    if (wrong !== '') expect(logs.join('\n')).not.toContain(wrong)
  })

  it('a notification with no client_state, or for a connection with no credential, is dropped', async () => {
    const a = rig()
    await handle(event({ client_state: undefined }), a.host, deps)
    const b = rig({ credential: null })
    await handle(event(), b.host, deps)
    expect(a.host.recorded.workflowCreations).toEqual([])
    expect(b.host.recorded.workflowCreations).toEqual([])
  })

  it.each([
    ['another connector’s or gone', { connection_id: 'zz' }, undefined],
    ['reauth_required', {}, { id: 'c1', capabilities: ['capture'], status: 'reauth_required' as const }],
    ['suspended', {}, { id: 'c1', capabilities: ['capture'], status: 'suspended' as const }],
    ['without capture', {}, { id: 'c1', capabilities: ['send'] as const }],
  ])('a notification for a connection that is %s is ignored', async (_n, over, conn) => {
    const { host } = rig(conn === undefined ? {} : { connections: [conn as never] })
    await handle(event(over), host, deps)
    expect(host.recorded.workflowCreations).toEqual([])
  })

  it('missed starts sync; reauthorizationRequired and subscriptionRemoved start maintain', async () => {
    const { host } = rig()
    await handle(event({ type: 'lifecycle', lifecycle_event: 'missed' }), host, deps)
    await handle(event({ type: 'lifecycle', lifecycle_event: 'reauthorizationRequired' }), host, deps)
    await handle(event({ type: 'lifecycle', lifecycle_event: 'subscriptionRemoved' }), host, deps)
    await handle(event({ type: 'lifecycle', lifecycle_event: 'somethingNew' }), host, deps)
    expect(host.recorded.workflowCreations.map((c) => [c.name, c.options?.id])).toEqual([
      ['sync', `c1-${MINUTE_NO}`],
      ['maintain', `c1-maintain-${MINUTE_NO}`],
      ['maintain', `c1-maintain-${MINUTE_NO}`],
    ])
  })

  it('a refused create (an existing id) is logged and the request still succeeds', async () => {
    const { host } = rig()
    const refusing: ConnectorHost = {
      ...host,
      workflow: () => ({
        create: async () => {
          throw new Error('instance.already_exists')
        },
        get: async () => ({}),
      }),
    }
    await expect(handle(event(), refusing, deps)).resolves.toBeUndefined()
    expect(logs.join('\n')).toMatch(/c1/)
    expect(logs.join('\n')).toMatch(/Error/)
  })

  it('a notification names no secret in what it logs when it is accepted', async () => {
    const { host } = rig()
    await handle(event(), host, deps)
    expect(logs.join('\n')).not.toContain(CLIENT_STATE)
    expect(createFakeHost).toBeTypeOf('function')
  })
})
