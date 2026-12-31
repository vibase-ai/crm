// The errors the Workflows throw (CHN1132). Their messages name a rule or an error class, never a message, a token or a credential: a failing instance's error is logged by [[CHN1081]]'s line.
export class OutlookWorkflowParamsError extends Error {
  override name = 'OutlookWorkflowParamsError'
}
/** A run that stops with its resume point kept (planner decision 5): an outage past a step's retries, or the end of the throttling sleeps. */
export class SyncStoppedError extends Error {
  override name = 'SyncStoppedError'
}
/** The throttling sleeps ran out: Graph is, for this run, an outage (recorded as one, CHN1152). */
export class ThrottleGaveUpError extends SyncStoppedError {}
/** Graph answered a request with a status this connector does not handle; the step is retried. */
export class GraphRequestError extends Error {
  override name = 'GraphRequestError'
  constructor(readonly status: number) {
    super(`graph answered ${status}`)
  }
}
/** `429` or `503`: the walk sleeps `seconds` (or its own backoff when null) and reads again. */
export class GraphThrottledError extends Error {
  override name = 'GraphThrottledError'
  constructor(readonly seconds: number | null) {
    super('graph throttled the request')
  }
}
