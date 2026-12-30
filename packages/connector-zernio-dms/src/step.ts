// The Workflow step as the connector uses it (CHN1126), and the step budget of one instance (1126.2). Cloudflare caps an instance at 1,024 steps (`cloudflare-workflows`); a retry of a step is a step, so the pinned page budget is
// `(pages + terminal steps) x (retries + 1)` under the cap. An instance that reaches the budget continues in a new one, carrying its cursor in the params.

export interface StepConfig {
  retries?: { limit: number; delay: string; backoff?: 'constant' | 'linear' | 'exponential' }
  timeout?: string
}

/** What `run(event, step, host)` is given by core's Workflow (Cloudflare's own `step`); plain data in, plain data out. */
export interface StepLike {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>
  do<T>(name: string, config: StepConfig, fn: () => Promise<T>): Promise<T>
  sleep(name: string, durationMs: number): Promise<void>
}

export const STEP_RETRIES = 2
export const STEP_CONFIG: StepConfig = {
  retries: { limit: STEP_RETRIES, delay: '10 seconds', backoff: 'exponential' },
  timeout: '2 minutes',
}
/** Cloudflare's cap on the steps of one instance. */
export const STEP_CAP = 1024
/** Work steps (a page, a sleep, a health read) one instance runs before it continues in a new one. */
export const PAGE_BUDGET = 300
/** Steps outside the budget: loading the connection, the chain step, and two of slack. */
export const TERMINAL_STEPS = 4
/** The worst case the cap must hold: every step retried as far as its config allows. */
export const worstCaseSteps = (pages = PAGE_BUDGET, terminal = TERMINAL_STEPS, retries = STEP_RETRIES): number =>
  (pages + terminal) * (retries + 1)

export const HOUR_MS = 3_600_000
/** 1126.3: a backfill that waits on a broken account ends after 7 days of hourly waits. */
export const MAX_WAIT_HOURS = 168
/** D19: the sweep reads the conversations changed in the last 48 hours. */
export const SWEEP_WINDOW_MS = 48 * HOUR_MS

export type EndedBecause =
  | 'done'
  | 'chained'
  | 'gave_up'
  | 'gone'
  | 'budget'
  | 'unhealthy'
  | 'rejected'
  | 'inactive'
  | 'unavailable'

/** What a Workflow run returns (plain data). */
export interface RunSummary {
  ended: EndedBecause
  captured: number
  existing: number
  skipped: Record<string, number>
  /** CHN1152 D8: the `429` waits this instance took. */
  rate_waits: number
  steps: number
}
