// The `maintain` Workflow ([[CHN211]] D19, [[CHN1132]]): keeps the two Graph subscriptions of one connection alive from Graph's own list, which is the record (nothing is stored). Params `{ connection_id }`.
//   - the connection is read first and the run ends quietly, with no Graph call, when it is gone, not `active` or without `capture` (planner decision 7);
//   - ours are the subscriptions whose `notificationUrl` is the credential's `notification_url` plus `?connection=<id>` (decision 2): another connection's, another URL's and another resource's are never touched;
//   - per resource (Inbox, Sent Items): none of ours is created; one expiring within three days is renewed to now + 10,000 minutes; any further one of ours is a duplicate and is deleted (the one expiring last is kept).
import type { ConnectorHost } from '@vibase/connector'
import { GraphRequestError, OutlookWorkflowParamsError } from './errors.js'
import { GraphError, graph as defaultGraph, type Graph } from './graph.js'
import { graphPath } from './microsoft.js'
import { PREFER_IMMUTABLE } from './read.js'
import { Run } from './run.js'
import type { StepLike } from './step.js'

export interface MaintainEvent {
  payload?: unknown
  timestamp?: Date
  instanceId?: string
}
export interface MaintainDeps {
  graph?: Graph
  now?: () => number
}
export interface MaintainSummary {
  ended: 'done' | 'gone' | 'stopped' | 'no_notification_url'
  created: number
  renewed: number
  deleted: number
}

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
/** D18: Graph's mail maximum is 10,080 minutes; a margin under it. */
const EXPIRY_MINUTES = 10_000
const RENEW_WITHIN_MS = 3 * DAY_MS
const RESOURCES = {
  inbox: "/me/mailFolders('inbox')/messages",
  sent: "/me/mailFolders('sentitems')/messages",
} as const
type Which = keyof typeof RESOURCES
const same = (resource: string) => resource.replace(/^\//, '').toLowerCase()

interface Listed {
  id: string
  resource: string
  expires: number
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

async function usable(host: ConnectorHost, id: string): Promise<boolean> {
  const c = (await host.connections()).find((x) => x.id === id)
  return c !== undefined && c.status === 'active' && c.capabilities.includes('capture')
}

export async function runMaintain(
  event: MaintainEvent,
  step: StepLike,
  host: ConnectorHost,
  deps: MaintainDeps = {},
): Promise<MaintainSummary> {
  const p = isRecord(event.payload) ? event.payload : {}
  if (typeof p.connection_id !== 'string' || p.connection_id === '')
    throw new OutlookWorkflowParamsError('the Workflow params name no connection_id')
  const id = p.connection_id
  const g = deps.graph ?? defaultGraph
  const now = deps.now ?? Date.now
  const run = new Run(step)
  const out: MaintainSummary = { ended: 'done', created: 0, renewed: 0, deleted: 0 }

  if (!(await run.terminal('load', () => usable(host, id)))) return { ...out, ended: 'gone' }

  const credentialOf = async (): Promise<{ notification_url?: string; client_state?: string } | null> => {
    const c = await host.credentials(id)
    return isRecord(c) ? (c as { notification_url?: string; client_state?: string }) : null
  }
  /** Runs a step body that calls Graph; a dead grant (already marked `reauth_required`) ends the run quietly. */
  const guarded = async <T>(prefix: string, fn: () => Promise<T>): Promise<T | 'dead'> => {
    return run.work(prefix, async () => {
      try {
        return await fn()
      } catch (err) {
        // A verdict is not retried: the step answers it as data.
        if (err instanceof GraphError && err.code !== 'microsoft_unavailable') return 'dead' as const
        throw err
      }
    })
  }

  const listed = await guarded('list', async () => {
    const credential = await credentialOf()
    const base = typeof credential?.notification_url === 'string' ? credential.notification_url : ''
    if (base === '') return { url: '', subs: [] as Listed[] }
    const url = `${base}?connection=${encodeURIComponent(id)}`
    const subs: Listed[] = []
    let path: string | null = '/subscriptions'
    for (let pages = 0; path !== null && pages < 10; pages++) {
      const res: Response = await g.request(host, id, path)
      if (!res.ok) throw new GraphRequestError(res.status)
      const body: unknown = await res.json()
      if (!isRecord(body)) throw new GraphRequestError(res.status)
      for (const s of Array.isArray(body.value) ? body.value : [])
        if (isRecord(s) && s.notificationUrl === url && typeof s.id === 'string' && typeof s.resource === 'string')
          subs.push({ id: s.id, resource: s.resource, expires: Date.parse(String(s.expirationDateTime)) })
      path = typeof body['@odata.nextLink'] === 'string' ? graphPath(body['@odata.nextLink']) : null
    }
    return { url, subs }
  })
  if (listed === 'dead') return { ...out, ended: 'stopped' }
  if (listed.url === '') {
    console.log(
      `[outlook] maintain skipped for connection ${id}: its credential holds no notification_url (reconnect it)`,
    )
    return { ...out, ended: 'no_notification_url' }
  }

  const expiry = () => new Date(now() + EXPIRY_MINUTES * MINUTE_MS).toISOString()
  for (const which of Object.keys(RESOURCES) as Which[]) {
    const mine = listed.subs
      .filter((s) => same(s.resource) === same(RESOURCES[which]))
      .sort((a, b) => (Number.isNaN(b.expires) ? 0 : b.expires) - (Number.isNaN(a.expires) ? 0 : a.expires))
    const keep = mine[0]
    for (const dup of mine.slice(1)) {
      const r = await guarded(`delete-${which}`, async () => {
        const res = await g.request(host, id, `/subscriptions/${encodeURIComponent(dup.id)}`, { method: 'DELETE' })
        if (!res.ok && res.status !== 404) throw new GraphRequestError(res.status)
        return { deleted: 1 }
      })
      if (r === 'dead') return { ...out, ended: 'stopped' }
      out.deleted += r.deleted
    }
    if (keep === undefined) {
      const r = await guarded(`create-${which}`, async () => {
        const credential = await credentialOf()
        const res = await g.request(host, id, '/subscriptions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', prefer: PREFER_IMMUTABLE },
          body: JSON.stringify({
            changeType: 'created',
            notificationUrl: listed.url,
            lifecycleNotificationUrl: listed.url,
            resource: RESOURCES[which],
            expirationDateTime: expiry(),
            clientState: credential?.client_state ?? '',
          }),
        })
        // A duplicate (409) is a subscription made since the list was read: the next run sees it.
        if (!res.ok && res.status !== 409) throw new GraphRequestError(res.status)
        return { created: res.ok ? 1 : 0 }
      })
      if (r === 'dead') return { ...out, ended: 'stopped' }
      out.created += r.created
    } else if (Number.isNaN(keep.expires) || keep.expires - now() < RENEW_WITHIN_MS) {
      const r = await guarded(`renew-${which}`, async () => {
        const res = await g.request(host, id, `/subscriptions/${encodeURIComponent(keep.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expirationDateTime: expiry() }),
        })
        if (!res.ok) throw new GraphRequestError(res.status)
        return { renewed: 1 }
      })
      if (r === 'dead') return { ...out, ended: 'stopped' }
      out.renewed += r.renewed
    }
  }
  return out
}
