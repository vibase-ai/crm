// The Workflow step as the connector uses it (CHN1132, [[CHN211]] D17) and the step budget of one instance (1132.3). Cloudflare caps an instance at 1,024 steps (`cloudflare-workflows`); a retry of a step is a step, so the pinned page budget
// is `(work steps + terminal steps) x (retries + 1)` under the cap. An instance that reaches the budget continues in a new one, carrying its folder and link in the params.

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
  timeout: '5 minutes',
}
/** Cloudflare's cap on the steps of one instance. */
export const STEP_CAP = 1024
/** Work steps (a page, a sleep) one instance runs before it continues in a new one. */
export const PAGE_BUDGET = 300
/** Steps outside the budget: loading the connection, the two folder starts, the chain step, a reset, the record and slack. */
export const TERMINAL_STEPS = 7
/** The worst case the cap must hold: every step retried as far as its config allows. */
export const worstCaseSteps = (pages = PAGE_BUDGET, terminal = TERMINAL_STEPS, retries = STEP_RETRIES): number =>
  (pages + terminal) * (retries + 1)

/** What a Workflow run returns (plain data). */
export type EndedBecause = 'done' | 'chained' | 'gone' | 'stopped' | 'held' | 'no_notification_url'
export interface RunSummary {
  ended: EndedBecause
  captured: number
  existing: number
  skipped: Record<string, number>
  steps: number
}
