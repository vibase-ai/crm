// The Workflow classes core wraps (CHN1072 D9): plain classes, because the reader loads the declaration in Node.
import type { ConnectorHost } from '@vibase/connector'
import { type BackfillEvent, runBackfill } from './backfill.js'
import { runSweep } from './sweep.js'
import type { StepLike } from './step.js'

export class Backfill {
  run(event: BackfillEvent, step: StepLike, host: ConnectorHost) {
    return runBackfill(event, step, host)
  }
}
export class Sweep {
  run(event: BackfillEvent, step: StepLike, host: ConnectorHost) {
    return runSweep(event, step, host)
  }
}
