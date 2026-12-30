// The sweep Workflow (CHN213 D19, D20, CHN1126): per connection and hour, the account's health first, then the conversations changed in the last 48 hours and their messages from that instant. Stateless: the next hour's window overlaps this one
// and capture dedupes (so a message a webhook gave up on is found within the hour). It stops at its own step budget without chaining (1126.5). Params: `{ connection_id }`; the window starts at the event's timestamp, the same on a retry.
import type { ConnectorHost } from '@vibase/connector'
import { checkAccount } from './account.js'
import { type BackfillEvent } from './backfill.js'
import { ZernioWorkflowParamsError } from './read.js'
import { recordStep, UNREACHABLE } from './record.js'
import { load, Run } from './run.js'
import { type RunSummary, type StepLike, SWEEP_WINDOW_MS } from './step.js'
import { freshState, type Totals, walk } from './walk.js'
import { isRecord } from './zernio.js'

export async function runSweep(event: BackfillEvent, step: StepLike, host: ConnectorHost): Promise<RunSummary> {
  const p = isRecord(event.payload) ? event.payload : {}
  if (typeof p.connection_id !== 'string' || p.connection_id === '')
    throw new ZernioWorkflowParamsError('the Workflow params name no connection_id')
  const run = new Run(step, host)
  const totals: Totals = { captured: 0, existing: 0, skipped: {} }
  const done = (ended: RunSummary['ended']): RunSummary => ({
    ended,
    ...totals,
    rate_waits: run.rateWaits,
    steps: run.used,
  })
  const conn = await load(run, p.connection_id)
  if (conn === null) return done('gone')
  const at = event.timestamp === undefined ? Date.now() : new Date(event.timestamp).getTime()
  const since = new Date(at - SWEEP_WINDOW_MS).toISOString()
  for (;;) {
    if (!run.has(2)) return done('budget')
    const h = await run.work('health', () => checkAccount(host, conn)).catch(() => null)
    // D7: an outage is recorded where there is room for it (a run at its cap leaves it to the next hour).
    if (h === null) {
      await recordStep(run, conn.id, { ok: false, code: UNREACHABLE })
      return done('unavailable')
    }
    if (h.status === null || h.status === 'suspended') return done('gone')
    if (h.kind === 'rate') {
      await run.sleep('rate', h.seconds * 1000)
      continue
    }
    if (h.kind === 'rejected') return done('rejected')
    if (h.kind !== 'healthy') return done('unhealthy')
    break
  }
  const end = await walk(run, conn, freshState(), totals, { kind: 'sweep', since })
  // D7: `done` is "brought up to date" only once the backfill's own success is recorded, so `last_synced_at` never claims a history still arriving.
  if (end === 'done') await recordStep(run, conn.id, { ok: true }, { onlyAfterHistory: true })
  if (end === 'unavailable') await recordStep(run, conn.id, { ok: false, code: UNREACHABLE })
  return done(
    end === 'done'
      ? 'done'
      : end === 'budget'
        ? 'budget'
        : end === 'rejected'
          ? 'rejected'
          : end === 'unavailable'
            ? 'unavailable'
            : 'inactive',
  )
}
