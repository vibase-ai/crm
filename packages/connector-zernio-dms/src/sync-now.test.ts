import { describe, expect, it, vi } from 'vitest'
import { createFakeHost } from '@vibase/connector'
import zernio from './index.js'
import { syncNow } from './sync-now.js'

// [[CHN1178]] group 4 (D5): `sync` starts a `sweep` at the minute's own id, never the tick's hourly one.
const T = Date.parse('2026-12-31T10:00:20Z')
const MIN = Math.floor(T / 60_000)
const HOUR = Math.floor(T / 3_600_000)
const host = () => createFakeHost({ workflows: ['backfill', 'sweep'], channels: ['whatsapp'] })
const conn = { id: 'z1', account_id: 'acct', capabilities: ['capture', 'send'] as const }

describe('CHN1178 group 4: Zernio sync', () => {
  it('is declared', () => expect(typeof zernio.sync).toBe('function'))
  it('creates sweep at <id>-now-<epoch minute>, never <id>-<hour>', async () => {
    const h = host()
    await syncNow(conn, h, { now: () => T })
    expect(h.recorded.workflowCreations).toEqual([
      { name: 'sweep', options: { id: `z1-now-${MIN}`, params: { connection_id: 'z1' } } },
    ])
    expect((h.recorded.workflowCreations[0]!.options as { id: string }).id).not.toBe(`z1-${HOUR}`)
  })
  it('a refused create is a log line, not a throw', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const h = {
      ...host(),
      workflow: () => ({ create: async () => Promise.reject(new Error('exists')), get: async () => null }),
    }
    await expect(syncNow(conn, h as never, { now: () => T })).resolves.toBeUndefined()
    expect(err).toHaveBeenCalledTimes(1)
    err.mockRestore()
  })
  it('a connection without capture starts nothing', async () => {
    const h = host()
    await syncNow({ ...conn, capabilities: ['send'] }, h, { now: () => T })
    expect(h.recorded.workflowCreations).toEqual([])
  })
})
