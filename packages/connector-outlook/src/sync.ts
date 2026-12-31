// The `sync` Workflow ([[CHN211]] D17, [[CHN1132]]): Graph delta per folder (Inbox, Sent Items), one step per page. Params `{ connection_id, folder?, link?, seq? }`: the last three continue a chain (planner decision 3).
//   - every run reads its connection first and ends quietly, with no Graph call, when it is gone, not `active` or without `capture` (decision 7);
//   - a folder's cursors on the host: `<folder>` (the final delta link, which the next round starts from) and `<folder>-resume` (`{ link, at, stopped? }`: where a first round is, saved after every page, so a run that stops loses nothing and a
//     plain run does not start a second walk over a folder a live walker holds, decision 4);
//   - a page that cannot go on returns a plain answer (`reset`, `throttled`, `ended`) rather than throwing, so the run sleeps, restarts or ends where it can; a failure past the step's retries stops the run with the point kept (decision 5).
import type { CapturedMessage, ConnectorHost, SyncOutcome } from '@vibase/connector'
import {
  GraphRequestError,
  GraphThrottledError,
  OutlookWorkflowParamsError,
  SyncStoppedError,
  ThrottleGaveUpError,
} from './errors.js'
import { GraphError, graph as defaultGraph, type Graph } from './graph.js'
import { Budget } from './budget.js'
import { MESSAGE_MAX_BYTES, PREFER_IMMUTABLE, readBody, readMeta, tooLarge } from './read.js'
import type { Folder } from './map.js'
import { GRAPH_BASE, graphErrorCode, graphPath, retryAfterSeconds } from './microsoft.js'
import { Run } from './run.js'
import { PAGE_BUDGET, type RunSummary, type StepLike } from './step.js'

export interface SyncEvent {
  payload?: unknown
  timestamp?: Date
  instanceId?: string
}
export interface SyncDeps {
  graph?: Graph
  now?: () => number
  /** The page budget of one instance (tests lower it; the shipped value is `PAGE_BUDGET`). */
  pageBudget?: number
}

const FOLDERS: readonly Folder[] = ['inbox', 'sent']
/** Graph's well-known folder names. */
const WELL_KNOWN: Record<Folder, string> = { inbox: 'inbox', sent: 'sentitems' }
const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
/** D17: the first round reads the last 30 days. */
const FIRST_ROUND_DAYS = 30
/** Decision 4: a resume point saved within this long ago, and not marked stopped, is a live walker's. */
const WALKER_LIVE_MS = 2 * 3_600_000
const PAGE_SIZE = 25
const MESSAGE_CONCURRENCY = 4
/** The kit's cursor values are at most 8,192 characters. */
const CURSOR_MAX = 8192
/** A read reserves at least this much before its size is known to be larger. */
const MIN_RESERVE = 64 * 1024
const MAX_THROTTLES = 5
const BASE_BACKOFF_S = 30

interface Params {
  connection_id: string
  folder: Folder | null
  link: string | null
  seq: number
}
function parse(payload: unknown): Params {
  const p = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
  if (typeof p.connection_id !== 'string' || p.connection_id === '')
    throw new OutlookWorkflowParamsError('the Workflow params name no connection_id')
  const folder = FOLDERS.find((f) => f === p.folder) ?? null
  return {
    connection_id: p.connection_id,
    folder,
    link: folder !== null && typeof p.link === 'string' && p.link !== '' ? p.link : null,
    seq: typeof p.seq === 'number' && Number.isInteger(p.seq) && p.seq >= 0 ? p.seq : 0,
  }
}

/** CHN1152 D3: the outage code the connector already names (`graph.ts`); a throttled walk that gave up is an outage too. */
const UNREACHABLE = 'microsoft_unavailable'

/** CHN1152 D4: the record is one terminal step (a replay finds its cached result and writes nothing twice). A connection gone or not ours is not a failure of the run. */
async function record(run: Run, host: ConnectorHost, id: string, outcome: SyncOutcome): Promise<void> {
  await run.terminal('record', async () => {
    try {
      await host.recordSync(id, outcome)
      return { recorded: true }
    } catch (err) {
      const code = hostCode(err)
      if (code === 'connection_not_found' || code === 'connection_not_owned') return { recorded: false }
      throw err
    }
  })
}

const resumeName = (f: Folder) => `${f}-resume`
interface Resume {
  link: string
  at: number
  stopped?: boolean
  /** The instance that claimed the folder: a retry of its own step is not held back by its own claim. */
  by?: string
}
function readResume(v: string | null): Resume | null {
  if (v === null) return null
  try {
    const r: unknown = JSON.parse(v)
    if (
      typeof r === 'object' &&
      r !== null &&
      typeof (r as Resume).link === 'string' &&
      typeof (r as Resume).at === 'number'
    )
      return r as Resume
  } catch {
    // an unreadable point is no point: the folder starts over
  }
  return null
}
async function saveResume(host: ConnectorHost, id: string, f: Folder, r: Resume): Promise<void> {
  const v = JSON.stringify(r)
  // A link too long for the cursor is not saved: the point is lost, the round is not (the chain's params carry its link).
  if (v.length <= CURSOR_MAX) await host.setCursor(id, resumeName(f), v)
}

/** The first request of a folder's 30-day round. */
const firstUrl = (f: Folder, now: number): string =>
  `${GRAPH_BASE}/me/mailFolders/${WELL_KNOWN[f]}/messages/delta?changeType=created&$filter=${encodeURIComponent(
    `receivedDateTime ge ${new Date(now - FIRST_ROUND_DAYS * DAY_MS).toISOString()}`,
  )}&$select=id`

/** The check-first step (decision 7): whether the connection is one to read at all. */
async function usable(host: ConnectorHost, p: Params): Promise<boolean> {
  const c = (await host.connections()).find((x) => x.id === p.connection_id)
  return c !== undefined && c.status === 'active' && c.capabilities.includes('capture')
}

/**
 * Where a folder's walk starts (D17, decisions 3 and 4), decided just before the folder is walked: from its delta link; else from its resume point unless a live walker holds it; else a fresh 30-day round. A first round claims the folder
 * with its link, so the runs that follow find a live walker; the claim carries this instance's id, so a retry of this very step is not held back by it.
 */
async function start(
  host: ConnectorHost,
  id: string,
  folder: Folder,
  now: number,
  instance: string,
): Promise<{ held: true } | { held: false; link: string }> {
  const delta = await host.cursor(id, folder)
  if (delta !== null) return { held: false, link: delta }
  const resume = readResume(await host.cursor(id, resumeName(folder)))
  if (
    resume !== null &&
    resume.stopped !== true &&
    now - resume.at < WALKER_LIVE_MS &&
    (instance === '' || resume.by !== instance)
  )
    return { held: true }
  const link = resume?.link ?? firstUrl(folder, now)
  await saveResume(host, id, folder, { link, at: now, ...(instance === '' ? {} : { by: instance }) })
  return { held: false, link }
}

interface Totals {
  captured: number
  existing: number
  skipped: Record<string, number>
}
type PageResult =
  | {
      kind: 'page'
      next: string | null
      delta: string | null
      captured: number
      existing: number
      skipped: Record<string, number>
    }
  | { kind: 'reset' }
  | { kind: 'throttled'; seconds: number | null }
  | { kind: 'ended' }

const isDead = (err: unknown): boolean => err instanceof GraphError && err.code !== 'microsoft_unavailable'
const hostCode = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null ? (err as { code?: string }).code : undefined

/**
 * Runs `fn` over `items`, at most `limit` at a time. After the first failure no worker takes a new item, and the pool waits for the reads in flight to settle before it rethrows that first error: no request outlives the step that
 * started it, and none continues through the sleep that follows a throttle (decision 1132.20). `onFail` wakes anything waiting on the failed read.
 */
async function pool<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number, stopped: () => boolean) => Promise<void>,
  onFail: () => void,
): Promise<void> {
  let next = 0
  let failed = false
  let first: unknown
  const stopped = () => failed
  const worker = async () => {
    while (!failed) {
      const i = next++
      if (i >= items.length) return
      try {
        await fn(items[i] as T, i, stopped)
      } catch (err) {
        if (!failed) first = err
        failed = true
        onFail()
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (failed) throw first
}

/** One page: the delta page, the messages `host.known` does not hold, their capture, and the folder's cursors. A step's whole body: a retry re-reads the page and capture drops what it has. */
async function page(
  host: ConnectorHost,
  g: Graph,
  id: string,
  folder: Folder,
  link: string,
  now: number,
): Promise<PageResult> {
  const totals: Totals = { captured: 0, existing: 0, skipped: {} }
  try {
    const res = await g.request(host, id, graphPath(link), {
      headers: { prefer: `${PREFER_IMMUTABLE}, odata.maxpagesize=${PAGE_SIZE}` },
    })
    if (!res.ok) {
      if (res.status === 410 || (await graphErrorCode(res)) === 'syncStateNotFound') return { kind: 'reset' }
      if (res.status === 429 || res.status === 503) return { kind: 'throttled', seconds: retryAfterSeconds(res) }
      throw new GraphRequestError(res.status)
    }
    const body = (await res.json()) as Record<string, unknown>
    const items = Array.isArray(body.value) ? body.value : []
    const ids = [
      ...new Set(
        items
          .filter((i): i is Record<string, unknown> => typeof i === 'object' && i !== null && !('@removed' in i))
          .map((i) => i.id)
          .filter((x): x is string => typeof x === 'string' && x !== ''),
      ),
    ]
    const held = new Set<string>()
    for (let i = 0; i < ids.length; i += 100) for (const k of await host.known(id, ids.slice(i, i + 100))) held.add(k)
    totals.existing += held.size
    const fresh = ids.filter((x) => !held.has(x))

    // Messages are read at most four at a time and captured as they are read; a read starts only while the bytes in flight plus the batch not yet captured stay under the cap (`budget.ts`).
    const budget = new Budget(MESSAGE_MAX_BYTES)
    const batch: Array<{ index: number; message: CapturedMessage; held: number }> = []
    let queue: Promise<void> = Promise.resolve()
    // Everything waiting is captured, at most 25 messages to a call, in page order.
    const capturing = async () => {
      while (batch.length > 0) {
        batch.sort((a, b) => a.index - b.index)
        const taken = batch.splice(0, PAGE_SIZE)
        try {
          const r = await host.capture(
            id,
            taken.map((t) => t.message),
          )
          totals.captured += r.captured
          totals.existing += r.existing
          if (r.skipped > 0) totals.skipped.not_captured = (totals.skipped.not_captured ?? 0) + r.skipped
        } finally {
          budget.release(taken.reduce((n, t) => n + t.held, 0))
        }
      }
    }
    const flush = (): Promise<void> => {
      queue = queue.then(capturing)
      return queue
    }
    const count = (reason: string) => {
      totals.skipped[reason] = (totals.skipped[reason] ?? 0) + 1
    }
    await pool(
      fresh,
      MESSAGE_CONCURRENCY,
      async (mid, index, stopped) => {
        const first = await readMeta(g, host, id, mid)
        if (stopped()) return
        if (first.kind === 'gone') return count('message_gone')
        if (tooLarge(first.meta)) return count('too_large')
        // A message whose size Graph does not report cannot be bounded: it reserves the whole budget and is read alone.
        const reserved = first.meta.size === null ? MESSAGE_MAX_BYTES : Math.max(first.meta.size, MIN_RESERVE)
        if (!(await budget.reserve(reserved, { stopped, uncaptured: () => batch.length > 0, flush }))) return
        let held = reserved
        let pushed = false
        try {
          if (stopped()) return budget.release(reserved)
          const read = await readBody(g, host, id, folder, mid, first.meta)
          if (read.kind === 'gone') {
            budget.release(reserved)
            return count('message_gone')
          }
          if (read.kind === 'skipped') {
            budget.release(reserved)
            return count(read.reason)
          }
          if (read.contentIdUnread)
            totals.skipped.content_id_unread = (totals.skipped.content_id_unread ?? 0) + read.contentIdUnread
          const actual =
            read.message.original.bytes.byteLength +
            read.message.attachments.reduce((n, a) => n + a.bytes.byteLength, 0)
          if (actual > reserved) {
            budget.add(actual - reserved)
            held = actual
          }
          batch.push({ index, message: read.message, held })
          pushed = true
          // A reader waiting on the budget finds the batch and captures it; a full batch is captured at once.
          budget.poke()
          if (batch.length >= PAGE_SIZE) await flush()
        } catch (err) {
          if (!pushed) budget.release(held)
          throw err
        }
      },
      () => budget.poke(),
    )
    await flush()

    const next = typeof body['@odata.nextLink'] === 'string' ? body['@odata.nextLink'] : null
    const delta = typeof body['@odata.deltaLink'] === 'string' ? body['@odata.deltaLink'] : null
    if (next !== null) {
      graphPath(next)
      await saveResume(host, id, folder, { link: next, at: now })
    } else if (delta !== null) {
      graphPath(delta)
      if (delta.length <= CURSOR_MAX) await host.setCursor(id, folder, delta)
      await host.setCursor(id, resumeName(folder), null)
    } else throw new GraphRequestError(res.status)
    return { kind: 'page', next, delta, ...totals }
  } catch (err) {
    if (isDead(err)) return { kind: 'ended' }
    if (err instanceof GraphThrottledError) return { kind: 'throttled', seconds: err.seconds }
    // The connection stopped being active under the run (a 401 elsewhere, an owner's suspend): nothing more to capture for it.
    const code = hostCode(err)
    if (code === 'connection_not_active' || code === 'connection_not_found' || code === 'capability_missing')
      return { kind: 'ended' }
    throw err
  }
}

async function markStopped(host: ConnectorHost, id: string, folder: Folder): Promise<void> {
  try {
    const r = readResume(await host.cursor(id, resumeName(folder)))
    if (r !== null && r.stopped !== true) await saveResume(host, id, folder, { ...r, stopped: true })
  } catch {
    // the point stays as it was: it goes stale within two hours
  }
}

export async function runSync(
  event: SyncEvent,
  step: StepLike,
  host: ConnectorHost,
  deps: SyncDeps = {},
): Promise<RunSummary> {
  const p = parse(event.payload)
  const g = deps.graph ?? defaultGraph
  const now = deps.now ?? Date.now
  const run = new Run(step, deps.pageBudget ?? PAGE_BUDGET)
  const totals: Totals = { captured: 0, existing: 0, skipped: {} }
  const summary = (ended: RunSummary['ended']): RunSummary => ({ ended, ...totals, steps: run.used })
  const add = (r: Extract<PageResult, { kind: 'page' }>) => {
    totals.captured += r.captured
    totals.existing += r.existing
    for (const [k, n] of Object.entries(r.skipped)) totals.skipped[k] = (totals.skipped[k] ?? 0) + n
  }

  if (!(await run.terminal('load', () => usable(host, p)))) return summary('gone')
  const id = p.connection_id
  let current: Folder | null = null
  let walked = 0
  let held = 0
  try {
    // A chain continues its folder; the folders before it were done by the instance that chained.
    for (const folder of FOLDERS.slice(p.folder === null ? 0 : FOLDERS.indexOf(p.folder))) {
      current = folder
      const f = { folder }
      let link: string
      if (folder === p.folder && p.link !== null) link = p.link
      else {
        const started = await run.terminal(`start-${folder}`, () =>
          start(host, id, folder, now(), event.instanceId ?? ''),
        )
        if (started.held) {
          held++
          continue
        }
        link = started.link
      }
      let resets = 0
      let throttles = 0
      for (;;) {
        if (!run.has(1)) {
          const nextId = `${id}-chain-${Math.floor(now() / MINUTE_MS)}-${p.seq + 1}`
          await run.terminal('chain', async () => {
            try {
              await host.workflow('sync').create({
                id: nextId,
                params: { connection_id: id, folder: f.folder, link, seq: p.seq + 1 },
              })
            } catch (err) {
              // An instance of that id already exists (a retry of this step after its create landed): it is the chain that was started.
              await host
                .workflow('sync')
                .get(nextId)
                .catch(() => {
                  throw err
                })
            }
            return { started: nextId }
          })
          return summary('chained')
        }
        const at = link
        const r = await run.work(`page-${f.folder}`, () => page(host, g, id, f.folder, at, now()))
        if (r.kind === 'ended') {
          await markStopped(host, id, f.folder)
          return summary('stopped')
        }
        if (r.kind === 'throttled') {
          if (throttles >= MAX_THROTTLES) throw new ThrottleGaveUpError('Graph kept throttling the walk')
          await run.sleep('throttled', (r.seconds ?? BASE_BACKOFF_S * 2 ** throttles) * 1000)
          throttles++
          continue
        }
        if (r.kind === 'reset') {
          // The saved link is no longer valid: a fresh 30-day round (captured mail is dropped by `known`). Once per folder per run.
          if (resets++ >= 1) throw new SyncStoppedError('Graph refused the fresh round too')
          link = await run.terminal('reset', async () => {
            const fresh = firstUrl(f.folder, now())
            await host.setCursor(id, f.folder, null)
            await saveResume(host, id, f.folder, { link: fresh, at: now() })
            return fresh
          })
          continue
        }
        throttles = 0
        add(r)
        if (r.delta !== null) break
        link = r.next as string
      }
      walked++
    }
  } catch (err) {
    if (current !== null) await markStopped(host, id, current)
    // CHN1152: an outage (Graph unavailable past the retries, or throttling that did not lift) is recorded; a failure of another kind is not named here.
    const outage =
      (err instanceof GraphError && err.code === 'microsoft_unavailable') ||
      err instanceof ThrottleGaveUpError ||
      (err instanceof GraphRequestError && err.status >= 500)
    if (outage) await record(run, host, id, { ok: false, code: UNREACHABLE }).catch(() => undefined)
    if (err instanceof SyncStoppedError) throw err
    throw new SyncStoppedError(`the sync stopped (${err instanceof Error ? err.name : 'error'})`, { cause: err })
  }
  // A folder held by a live walker is still arriving: only a run that walked every folder is "brought up to date" (1158.5); the next unheld run records.
  if (held > 0) return summary(walked === 0 ? 'held' : 'done')
  // CHN1152 D4: every folder is at its delta link (the connect sync's walk and every later one).
  await record(run, host, id, { ok: true })
  return summary('done')
}
