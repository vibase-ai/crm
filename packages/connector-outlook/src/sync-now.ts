// `sync` ([[CHN1178]] D3, D5): the person asked for a sync of one connection (`connections.sync`, Sync now). It only dispatches (invariant 11): one `sync` Workflow at `<connection id>-<epoch minute>`, the id the notification's and the send's runs use,
// so a click in the minute of another run finds the instance existing and coalesces. A connection that does not hold `capture` reads nothing.
import type { ConnectorHost, SyncConnection } from '@vibase/connector'
import { epochMinute, startWorkflow } from './start.js'

export async function syncNow(
  connection: SyncConnection,
  host: ConnectorHost,
  deps: { now?: () => number } = {},
): Promise<void> {
  if (!connection.capabilities.includes('capture')) return
  await startWorkflow(host, 'sync', connection.id, `${connection.id}-${epochMinute((deps.now ?? Date.now)())}`)
}
