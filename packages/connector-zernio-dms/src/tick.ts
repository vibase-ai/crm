// The hourly tick (CHN213 D19, invariant 11): it only dispatches. One `sweep` instance per connection that holds capture and is `active` or `reauth_required` (a `suspended` connection is the owner's), id `<connection id>-<epoch hour>` so a
// second tick in the hour finds the instance existing. It makes no request to Zernio; one connection's refused create does not stop the next.
import type { ConnectorHost } from '@vibase/connector'

export async function dispatchSweeps(host: ConnectorHost, now: number = Date.now()): Promise<void> {
  const hour = Math.floor(now / 3_600_000)
  for (const c of await host.connections()) {
    if (!c.capabilities.includes('capture') || c.status === 'suspended') continue
    try {
      await host.workflow('sweep').create({ id: `${c.id}-${hour}`, params: { connection_id: c.id } })
    } catch (err) {
      console.error(
        `[zernio-dms] sweep not started for connection ${c.id} (${err instanceof Error ? err.name : 'error'})`,
      )
    }
  }
}
