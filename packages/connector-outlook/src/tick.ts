// The tick ([[CHN211]] D20, [[CHN1132]], invariant 11): every 15 minutes one `sync` per `active` connection that holds `capture`, and on the six-hourly slot a `maintain` too. It only dispatches: it reads the connection list and creates instances,
// and makes no request to Microsoft. The ids carry the slot's minute (the 15-minute slot the run belongs to, so a run a minute late is the same slot), so a second tick of the slot finds the instance existing.
import type { ConnectorHost } from '@vibase/connector'
import { epochMinute, startWorkflow } from './start.js'

const TICK_MINUTES = 15
/** Every 24th tick. */
const MAINTAIN_MINUTES = 360

export async function dispatch(host: ConnectorHost, now: number = Date.now()): Promise<void> {
  const minute = epochMinute(now)
  const slot = minute - (minute % TICK_MINUTES)
  for (const c of await host.connections()) {
    if (c.status !== 'active' || !c.capabilities.includes('capture')) continue
    await startWorkflow(host, 'sync', c.id, `${c.id}-${slot}`)
    if (slot % MAINTAIN_MINUTES === 0) await startWorkflow(host, 'maintain', c.id, `${c.id}-maintain-${slot}`)
  }
}
