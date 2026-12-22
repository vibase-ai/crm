// CHN1126 group 1 (D18): `connected` starts the backfill Workflow for a connection that holds capture.
import { createFakeHost, type ConnectorHost } from '@vibase/connector'
import { describe, expect, it } from 'vitest'
import zernio from './index.js'
import { ACCOUNT_ID, OWN_NUMBER } from './fixtures.js'

const conn = (capabilities: Array<'capture' | 'send'>) => ({
  id: 'c1',
  account_id: ACCOUNT_ID,
  address: OWN_NUMBER,
  capabilities,
})
const host = () =>
  createFakeHost({ connections: [conn(['capture', 'send'])], workflows: ['backfill', 'sweep'], channels: ['whatsapp'] })

describe('CHN1126 D18: connected starts the backfill', () => {
  it('a connection with capture starts one instance whose id is the connection id, with its params', async () => {
    const h = host()
    await zernio.connected!(conn(['capture', 'send']), h)
    expect(h.recorded.workflowCreations).toEqual([
      { name: 'backfill', options: { id: 'c1', params: { connection_id: 'c1' } } },
    ])
  })
  it('a send-only connection starts none', async () => {
    const h = host()
    await zernio.connected!(conn(['send']), h)
    expect(h.recorded.workflowCreations).toEqual([])
  })
  it('a failure to create the instance is thrown, not swallowed', async () => {
    const h = host()
    const broken = {
      ...h,
      workflow: () => ({
        create: async () => {
          throw new Error('create_failed')
        },
        get: async () => ({}),
      }),
    } as ConnectorHost
    await expect(zernio.connected!(conn(['capture']), broken)).rejects.toThrow('create_failed')
  })
  it('the declaration carries both Workflows and the hourly tick', () => {
    expect(Object.keys(zernio.workflows ?? {}).sort()).toEqual(['backfill', 'sweep'])
    expect(zernio.tick?.every_minutes).toBe(60)
  })
})
