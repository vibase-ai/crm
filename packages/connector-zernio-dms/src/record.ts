// What the Workflows tell the connection about the history (CHN1152 D6, D7): the sync outcome recorded through `host.recordSync`, and the fact that the backfill finished, which the sweep reads before it may claim "brought up to date".
import { ConnectorHostError, type SyncOutcome } from '@vibase/connector'
import type { Run } from './run.js'

/** The codes a Workflow records (the connector's own words for them are in the app's row; 1152.22: one outage code, the one `read.ts` and `connect.ts` already use). */
export const UNREACHABLE = 'zernio_unreachable'
export const HISTORY_INCOMPLETE = 'zernio_history_incomplete'
/** The connector cursor the backfill sets when its walk is done (1152.25: the sweep's "backfill succeeded" fact; kept by the connector, no new column). */
export const HISTORY_DONE_CURSOR = 'history-done'

/** A host write that finds the connection gone or not ours is not a failure of the run: the record is skipped. Anything else is thrown into the step's retries. */
async function guarded(write: () => Promise<boolean>): Promise<{ recorded: boolean }> {
  try {
    return { recorded: await write() }
  } catch (err) {
    if (
      err instanceof ConnectorHostError &&
      (err.code === 'connection_not_found' || err.code === 'connection_not_owned')
    )
      return { recorded: false }
    throw err
  }
}

/** One counted step (1126.2) that records `outcome`; `false` when the budget has no room for it (the caller chains, or lets the next run say it). */
export async function recordStep(
  run: Run,
  connectionId: string,
  outcome: SyncOutcome,
  options: { markHistoryDone?: boolean; onlyAfterHistory?: boolean } = {},
): Promise<boolean> {
  if (!run.has(1)) return false
  await run.work('record', () =>
    guarded(async () => {
      if (options.onlyAfterHistory === true && (await run.host.cursor(connectionId, HISTORY_DONE_CURSOR)) === null)
        return false
      if (options.markHistoryDone === true) await run.host.setCursor(connectionId, HISTORY_DONE_CURSOR, '1')
      await run.host.recordSync(connectionId, outcome)
      return true
    }),
  )
  return true
}
