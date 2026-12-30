// One Workflow instance's steps (CHN1126, 1126.2): a counter against the page budget and unique step names (Cloudflare caches a step by its name).
import type { ConnectorHost, HostConnection } from '@vibase/connector'
import { PAGE_BUDGET, STEP_CONFIG, type StepLike } from './step.js'

export class Run {
  used = 0
  /** The `429` sleeps this instance took (CHN1152 D8). */
  rateWaits = 0
  private n = 0
  constructor(
    readonly step: StepLike,
    readonly host: ConnectorHost,
  ) {}
  /** Room for `more` work steps before the instance must continue in a new one. */
  has(more = 1): boolean {
    return this.used + more <= PAGE_BUDGET
  }
  private name(prefix: string): string {
    return `${prefix}-${++this.n}`
  }
  /** A step that counts against the budget: a page, a health read. */
  work<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
    this.used++
    return this.step.do(this.name(prefix), STEP_CONFIG, fn)
  }
  async sleep(prefix: string, ms: number): Promise<void> {
    this.used++
    if (prefix === 'rate') this.rateWaits++
    await this.step.sleep(this.name(prefix), ms)
  }
  /** A step outside the budget (loading the connection, starting the next instance). */
  terminal<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
    return this.step.do(this.name(prefix), STEP_CONFIG, fn)
  }
}

/** The connection as a Workflow reads it, plain data (no key, no credential). */
export interface Loaded {
  id: string
  account_id: string
  address: string
  status: HostConnection['status']
}

/** `null` when the connection is gone, holds no capture, has no address or is `suspended` (the owner's: no call is made for it): the run ends quietly (1126.7). */
export function load(run: Run, connectionId: string): Promise<Loaded | null> {
  return run.terminal('load', async () => {
    const c = (await run.host.connections()).find((x) => x.id === connectionId)
    if (c === undefined || !c.capabilities.includes('capture') || !c.address || c.status === 'suspended') return null
    return { id: c.id, account_id: c.account_id, address: c.address, status: c.status }
  })
}
