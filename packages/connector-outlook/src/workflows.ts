// The Workflow classes core wraps ([[CHN1072]] D9): plain classes, because the reader loads the declaration in Node. Their names are unique across connectors.
import type { ConnectorHost } from '@vibase/connector'
import { type MaintainEvent, runMaintain } from './maintain.js'
import type { StepLike } from './step.js'
import { type SyncEvent, runSync } from './sync.js'

export class OutlookSync {
  run(event: SyncEvent, step: StepLike, host: ConnectorHost) {
    return runSync(event, step, host)
  }
}
export class OutlookMaintain {
  run(event: MaintainEvent, step: StepLike, host: ConnectorHost) {
    return runMaintain(event, step, host)
  }
}
