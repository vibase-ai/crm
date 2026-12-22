// `connected` (CHN213 D18): a connection that holds capture gets the backfill Workflow, its instance id the connection id. A failure to start it is thrown: core logs it by class name and the connection stays (1124 D8).
import type { ConnectedConnection, ConnectorHost } from '@vibase/connector'

export async function connected(connection: ConnectedConnection, host: ConnectorHost): Promise<void> {
  if (!connection.capabilities.includes('capture')) return
  await host.workflow('backfill').create({ id: connection.id, params: { connection_id: connection.id } })
}
