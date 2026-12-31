// `sync` ([[CHN1178]] D3, D5): the person asked for a sync of one connection (`connections.sync`, Sync now). It only dispatches (invariant 11): one `sweep` at `<connection id>-now-<epoch minute>`. Never the tick's `<id>-<hour>`, which would find the
// hour's sweep and do nothing. A second click in the minute finds the instance existing. Two sweeps may overlap: a sweep is stateless (its window and walk state are the instance's own) and capture dedupes, so the worst case is a repeated read.
import type { ConnectorHost, SyncConnection } from '@vibase/connector'

export async function syncNow(
  connection: SyncConnection,
  host: ConnectorHost,
  deps: { now?: () => number } = {},
): Promise<void> {
  if (!connection.capabilities.includes('capture')) return
  const minute = Math.floor((deps.now ?? Date.now)() / 60_000)
  try {
    await host
      .workflow('sweep')
      .create({ id: `${connection.id}-now-${minute}`, params: { connection_id: connection.id } })
  } catch (err) {
    console.error(
      `[zernio-dms] sweep not started for connection ${connection.id} (${err instanceof Error ? err.name : 'error'})`,
    )
  }
}
