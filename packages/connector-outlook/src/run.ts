// One Workflow instance's steps (CHN1132, 1132.3): a counter against the page budget and unique step names (Cloudflare caches a step by its name).
import { PAGE_BUDGET, STEP_CONFIG, type StepLike } from './step.js'

export class Run {
  used = 0
  private n = 0
  constructor(
    readonly step: StepLike,
    readonly budget: number = PAGE_BUDGET,
  ) {}
  /** Room for `more` work steps before the instance must continue in a new one. */
  has(more = 1): boolean {
    return this.used + more <= this.budget
  }
  private name(prefix: string): string {
    return `${prefix}-${++this.n}`
  }
  /** A step that counts against the budget: a page. */
  work<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
    this.used++
    return this.step.do(this.name(prefix), STEP_CONFIG, fn)
  }
  async sleep(prefix: string, ms: number): Promise<void> {
    this.used++
    await this.step.sleep(this.name(prefix), ms)
  }
  /** A step outside the budget (loading the connection, starting the next instance). */
  terminal<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
    return this.step.do(this.name(prefix), STEP_CONFIG, fn)
  }
}
