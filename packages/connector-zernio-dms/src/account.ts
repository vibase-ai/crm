// Account health (CHN213 D20, CHN1126): the sweep and a backfill that waits read the account first. An account that needs reconnection, or is not `connected`, sets `reauth_required` and nothing is captured; a healthy one brings a
// `reauth_required` connection back to `active`. `suspended` is the owner's and never moves (1126.4). A `404` for the account (1126, the coder's call) is the same state: the owner has to look at the connection.
import type { ConnectionStatus, ConnectorHost } from '@vibase/connector'
import { markStatus, readZernio } from './read.js'

export const NEEDS_RECONNECTION = 'zernio_account_needs_reconnection'
export const ACCOUNT_NOT_FOUND = 'zernio_account_not_found'

export interface Health {
  kind: 'healthy' | 'unhealthy' | 'rejected' | 'gone' | 'rate'
  /** The wait Zernio asked for, with `rate`. */
  seconds: number
  /** The connection's status after the check; `null` when the connection is gone. */
  status: ConnectionStatus | null
}

async function statusOf(host: ConnectorHost, id: string): Promise<ConnectionStatus | null> {
  return (await host.connections()).find((c) => c.id === id)?.status ?? null
}

export async function checkAccount(
  host: ConnectorHost,
  connection: { id: string; account_id: string },
): Promise<Health> {
  const read = await readZernio(host, connection.id, `/accounts/${encodeURIComponent(connection.account_id)}`)
  const done = async (kind: Health['kind'], status: ConnectionStatus | null, seconds = 0): Promise<Health> => ({
    kind,
    seconds,
    status: status ?? (await statusOf(host, connection.id)),
  })
  if (read.kind === 'rate') return done('rate', null, read.seconds)
  if (read.kind === 'rejected') return done('rejected', null)
  if (read.kind === 'gone')
    return done('gone', await markStatus(host, connection.id, 'reauth_required', ACCOUNT_NOT_FOUND))
  const { body } = read
  // A field Zernio leaves out is unknown, never a value: only a stated `needsReconnection: true` or a stated status other than `connected` is unhealthy.
  const unhealthy = body.needsReconnection === true || (typeof body.status === 'string' && body.status !== 'connected')
  return unhealthy
    ? done('unhealthy', await markStatus(host, connection.id, 'reauth_required', NEEDS_RECONNECTION))
    : done('healthy', await markStatus(host, connection.id, 'active'))
}
