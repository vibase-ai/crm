// `handle` ([[CHN211]] D18, [[CHN1132]] planner decision 6): an event from the ingress is routed to the connection it names among this connector's own, its `client_state` compared with the credential's in constant time, and a coalesced run
// started: `sync` for a notification and for `missed`, `maintain` for `reauthorizationRequired` and `subscriptionRemoved`. Nothing is fetched here (Graph gives three seconds).
import { timingSafeEqual, type ConnectorHost, type ProviderEvent } from '@vibase/connector'
import { epochMinute, startWorkflow } from './start.js'

export async function handle(
  event: ProviderEvent,
  host: ConnectorHost,
  deps: { now?: () => number } = {},
): Promise<void> {
  const id = typeof event.connection_id === 'string' ? event.connection_id : ''
  const connection = (await host.connections()).find((c) => c.id === id)
  // Another connector's, gone, not active or not capturing: not ours to keep (its subscriptions lapse within seven days).
  if (connection === undefined || connection.status !== 'active' || !connection.capabilities.includes('capture')) return
  const credential = await host.credentials(id)
  const stored =
    typeof credential === 'object' && credential !== null
      ? (credential as { client_state?: unknown }).client_state
      : undefined
  const given = typeof event.client_state === 'string' ? event.client_state : ''
  if (typeof stored !== 'string' || stored === '' || !timingSafeEqual(given, stored)) {
    console.log(`[outlook] a notification for connection ${id} was dropped: its clientState does not match`)
    return
  }
  const minute = epochMinute((deps.now ?? Date.now)())
  const lifecycle = typeof event.lifecycle_event === 'string' ? event.lifecycle_event : undefined
  if (lifecycle === undefined || lifecycle === 'missed') return startWorkflow(host, 'sync', id, `${id}-${minute}`)
  if (lifecycle === 'reauthorizationRequired' || lifecycle === 'subscriptionRemoved')
    return startWorkflow(host, 'maintain', id, `${id}-maintain-${minute}`)
}
