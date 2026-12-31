import { describe, expect, it, vi } from 'vitest'
import outlook from './index.js'
import { syncNow } from './sync-now.js'
import { MINUTE, rig } from './rig.js'

// [[CHN1178]] group 4 (D5): `sync` starts the `sync` Workflow at `<connection id>-<epoch minute>`.
const T = Date.parse('2026-12-31T10:00:20Z')
const conn = { id: 'c1', account_id: 'ann-id', capabilities: ['capture', 'send'] as const }

describe('CHN1178 group 4: Outlook sync', () => {
  it('is declared', () => expect(typeof outlook.sync).toBe('function'))
  it('creates sync at <id>-<epoch minute>, the id a notification uses', async () => {
    const { host } = rig()
    await syncNow(conn, host, { now: () => T })
    expect(host.recorded.workflowCreations).toEqual([
      { name: 'sync', options: { id: `c1-${Math.floor(T / MINUTE)}`, params: { connection_id: 'c1' } } },
    ])
  })
  it('a second call in the minute asks for the same id (it coalesces)', async () => {
    const { host } = rig()
    await syncNow(conn, host, { now: () => T })
    await syncNow(conn, host, { now: () => T + 30_000 })
    const ids = host.recorded.workflowCreations.map((w) => (w.options as { id: string }).id)
    expect(new Set(ids).size).toBe(1)
  })
  it('a connection without capture starts nothing', async () => {
    const { host } = rig()
    await syncNow({ ...conn, capabilities: ['send'] }, host, { now: () => T })
    expect(host.recorded.workflowCreations).toEqual([])
    vi.restoreAllMocks()
  })
})
