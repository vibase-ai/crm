// `connected` ([[CHN211]] D17, D19, [[CHN1132]] planner decision 6): a connection that holds `capture` starts its first round (the backfill) and its subscriptions. It runs after a reconnect too, so the ids carry the minute: a reconnect in another
// minute starts new runs. Failing to start is a log line, never a throw: the connection stays and the tick starts the sync within 15 minutes.
import type { ConnectedConnection, ConnectorHost } from '@vibase/connector'
import { epochMinute, startWorkflow } from './start.js'

export async function connected(
  connection: ConnectedConnection,
  host: ConnectorHost,
  deps: { now?: () => number } = {},
): Promise<void> {
  if (!connection.capabilities.includes('capture')) return
  const minute = epochMinute((deps.now ?? Date.now)())
  await startWorkflow(host, 'sync', connection.id, `${connection.id}-connect-${minute}`)
  await startWorkflow(host, 'maintain', connection.id, `${connection.id}-maintain-${minute}`)
}
