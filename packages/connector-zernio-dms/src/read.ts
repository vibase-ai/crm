// Reading Zernio from a Workflow step (CHN1126) and moving a connection's status. A `401` sets `reauth_required` where it is seen (1126.6); a `429` is answered, not thrown, so the Workflow can sleep and repeat the page; an outage throws, so the step's
// retries run. Nothing here returns the key or a message's content.
import type { ConnectionStatus, ConnectorHost } from '@vibase/connector'
import { callZernio, isRecord, type ZernioJson } from './zernio.js'

/** 1126.7: params that name no connection id. The name is what core logs (`workflow <key> failed (<name>)`). */
export class ZernioWorkflowParamsError extends Error {
  override name = 'ZernioWorkflowParamsError'
}

export type ReadOutcome =
  | { kind: 'ok'; body: ZernioJson }
  | { kind: 'rate'; seconds: number }
  | { kind: 'rejected' }
  | { kind: 'gone' }

/**
 * Moves a connection between `active` and `reauth_required` and nowhere else (1126.4): a `suspended` connection is never touched, and a connection already in the target status makes no write. The status it is in afterwards, `null` when it is gone.
 */
export async function markStatus(
  host: ConnectorHost,
  connectionId: string,
  to: Exclude<ConnectionStatus, 'suspended'>,
  reason?: string,
): Promise<ConnectionStatus | null> {
  const connection = (await host.connections()).find((c) => c.id === connectionId)
  if (connection === undefined) return null
  const from = to === 'reauth_required' ? 'active' : 'reauth_required'
  if (connection.status !== from) return connection.status
  await host.setStatus(connectionId, to, reason)
  return to
}

export const KEY_REJECTED = 'zernio_key_rejected'

/** The wait Zernio asked for: `Retry-After`, else the body's `retryAfterSeconds`, else half a minute; between 1 second and 15 minutes. */
function waitOf(res: { retryAfterMs?: number; body: unknown }): number {
  const details = isRecord(res.body) && isRecord(res.body.error) ? res.body.error.details : undefined
  const fromBody =
    isRecord(details) && typeof details.retryAfterSeconds === 'number' ? details.retryAfterSeconds : undefined
  const seconds = res.retryAfterMs !== undefined ? res.retryAfterMs / 1000 : (fromBody ?? 30)
  return Math.min(900, Math.max(1, Math.ceil(seconds)))
}

/** One GET inside a step, with the workspace's key read here (a step's return is stored, so the key never leaves this function). */
export async function readZernio(
  host: ConnectorHost,
  connectionId: string,
  path: string,
  query: Record<string, string> = {},
): Promise<ReadOutcome> {
  const key = (await host.settings()).api_key ?? ''
  if (key === '') {
    await markStatus(host, connectionId, 'reauth_required', KEY_REJECTED)
    return { kind: 'rejected' }
  }
  const res = await callZernio(key, 'GET', path, { query })
  if (res.kind === 'network') throw new Error('zernio_unreachable')
  if (res.status === 401) {
    await markStatus(host, connectionId, 'reauth_required', KEY_REJECTED)
    return { kind: 'rejected' }
  }
  if (res.status === 429) return { kind: 'rate', seconds: waitOf(res) }
  if (res.status === 404) return { kind: 'gone' }
  if (res.status !== 200 || !isRecord(res.body)) throw new Error(`zernio_answered_${res.status}`)
  return { kind: 'ok', body: res.body }
}
