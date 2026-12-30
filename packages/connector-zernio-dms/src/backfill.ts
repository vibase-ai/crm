// The backfill Workflow (CHN213 D18, CHN1126): everything Zernio holds for the connection's account, one step per page, continuing in a new instance at the step budget (1126.2) and waiting out a broken account (1126.3). Params:
// `{ connection_id, seq?, state?, blocked?, waited_hours? }`; the first instance's id is the connection id, the next `<connection id>-<seq>`.
import type { ConnectorHost } from '@vibase/connector'
import { checkAccount } from './account.js'
import { ZernioWorkflowParamsError } from './read.js'
import { HISTORY_INCOMPLETE, recordStep, UNREACHABLE } from './record.js'
import { load, Run } from './run.js'
import { HOUR_MS, MAX_WAIT_HOURS, type RunSummary, type StepLike } from './step.js'
import { freshState, stateOf, type Totals, type WalkState, walk } from './walk.js'
import { isRecord } from './zernio.js'

export interface BackfillEvent {
  payload?: unknown
  timestamp?: Date
  instanceId?: string
}

interface Params {
  connection_id: string
  seq: number
  state: WalkState | null
  blocked: boolean
  waited_hours: number
}

function parse(payload: unknown): Params {
  const p = isRecord(payload) ? payload : {}
  if (typeof p.connection_id !== 'string' || p.connection_id === '')
    throw new ZernioWorkflowParamsError('the Workflow params name no connection_id')
  return {
    connection_id: p.connection_id,
    seq: typeof p.seq === 'number' && Number.isInteger(p.seq) && p.seq >= 0 ? p.seq : 0,
    state: stateOf(p.state),
    blocked: p.blocked === true,
    waited_hours: typeof p.waited_hours === 'number' && p.waited_hours > 0 ? Math.floor(p.waited_hours) : 0,
  }
}

const summary = (ended: RunSummary['ended'], run: Run, totals: Totals): RunSummary => ({
  ended,
  ...totals,
  rate_waits: run.rateWaits,
  steps: run.used,
})

/** CHN1152 D8: one line per instance end, in a terminal step so a replay after a sleep never writes it twice. The connection id and counts only. */
function endLine(connectionId: string, out: RunSummary): string {
  const skipped = Object.values(out.skipped).reduce((a, b) => a + b, 0)
  return `[zernio-dms] backfill ${out.ended} (connection ${connectionId}): captured ${out.captured}, existing ${out.existing}, skipped ${skipped}, rate waits ${out.rate_waits}, steps ${out.steps}`
}

export async function runBackfill(event: BackfillEvent, step: StepLike, host: ConnectorHost): Promise<RunSummary> {
  const p = parse(event.payload)
  const run = new Run(step, host)
  const totals: Totals = { captured: 0, existing: 0, skipped: {} }
  const out = await runInstance(p, run, totals, host)
  await run.terminal('end', async () => {
    console.log(endLine(p.connection_id, out))
    return null
  })
  return out
}

async function runInstance(p: Params, run: Run, totals: Totals, host: ConnectorHost): Promise<RunSummary> {
  const conn = await load(run, p.connection_id)
  if (conn === null) return summary('gone', run, totals)
  const state = p.state ?? freshState()
  let blocked = p.blocked
  let waited = p.waited_hours

  /** Reads the account; true when the walk may go on. A `429` sleeps and reads again. */
  const healthy = async (): Promise<'yes' | 'no' | 'down' | 'ended' | 'budget'> => {
    for (;;) {
      if (!run.has(2)) return 'budget'
      // An outage on the account read is the same wait (1126.17).
      const h = await run.work('health', () => checkAccount(host, conn)).catch(() => null)
      if (h === null) return 'down'
      if (h.status === null || h.status === 'suspended') return 'ended'
      if (h.kind === 'rate') {
        await run.sleep('rate', h.seconds * 1000)
        continue
      }
      return h.kind === 'healthy' ? 'yes' : 'no'
    }
  }

  /** 1126.3: an hour, then the account again, until it is healthy or 7 days have passed. */
  const waitForHealth = async (): Promise<'resumed' | 'gave_up' | 'ended' | 'budget'> => {
    for (;;) {
      if (waited >= MAX_WAIT_HOURS) {
        return 'gave_up'
      }
      if (!run.has(3)) return 'budget'
      await run.sleep('wait', HOUR_MS)
      waited++
      const h = await healthy()
      if (h === 'yes') return 'resumed'
      if (h === 'ended' || h === 'budget') return h
      // 'down' and 'no' wait another hour; the outage was recorded when the wait began.
    }
  }

  const chain = async (): Promise<RunSummary> => {
    const id = `${p.connection_id}-${p.seq + 1}`
    await run.terminal('chain', async () => {
      await host.workflow('backfill').create({
        id,
        params: { connection_id: p.connection_id, seq: p.seq + 1, state, blocked, waited_hours: waited },
      })
      return { started: id }
    })
    return summary('chained', run, totals)
  }

  // The first instance reads the account before it walks; a continuation trusts the walk's own calls.
  if (p.state === null && !blocked) {
    const h = await healthy()
    if (h === 'ended') return summary('gone', run, totals)
    if (h === 'budget') return chain()
    if (h === 'down') {
      // D6: the wait on an outage starts here; recorded once, not on every hourly read. No room to record: the next instance meets the same outage.
      if (!(await recordStep(run, conn.id, { ok: false, code: UNREACHABLE }))) return chain()
    }
    blocked = h === 'no' || h === 'down'
  }
  for (;;) {
    if (blocked) {
      const w = await waitForHealth()
      if (w === 'gave_up') {
        // D6: the history will not arrive; no room to record means the next instance gives up again and records.
        if (!(await recordStep(run, conn.id, { ok: false, code: HISTORY_INCOMPLETE }))) return chain()
        return summary('gave_up', run, totals)
      }
      if (w === 'ended') return summary('gone', run, totals)
      if (w === 'budget') return chain()
      blocked = false
    }
    const end = await walk(run, conn, state, totals, { kind: 'backfill' })
    if (end === 'done') {
      // D6: the walk is done: ok, and the connector's own fact that it is (D7). No room for the record step: the next instance finds the walk done and records.
      if (!(await recordStep(run, conn.id, { ok: true }, { markHistoryDone: true }))) return chain()
      return summary('done', run, totals)
    }
    if (end === 'budget') return chain()
    if (end === 'unavailable' && !(await recordStep(run, conn.id, { ok: false, code: UNREACHABLE }))) return chain()
    // `rejected`: the 401 set reauth_required where it was seen. `unavailable`: Zernio did not answer (1126.17). `inactive`: the connection is not active; the wait finds out whether it will be.
    blocked = true
  }
}
