// Starting a Workflow instance from a hook, a notification or the tick ([[CHN1132]] planner decision 6): a refused create (an existing id: the minute is coalesced; a missing binding) is one log line, connection id and error class,
// and never a throw (1126.14).
import type { ConnectorHost } from '@vibase/connector'

export const MINUTE_MS = 60_000
export const epochMinute = (ms: number): number => Math.floor(ms / MINUTE_MS)

export async function startWorkflow(
  host: ConnectorHost,
  name: 'sync' | 'maintain',
  connectionId: string,
  id: string,
): Promise<void> {
  try {
    await host.workflow(name).create({ id, params: { connection_id: connectionId } })
  } catch (err) {
    console.error(
      `[outlook] ${name} not started for connection ${connectionId} (${err instanceof Error ? err.name : 'error'})`,
    )
  }
}
