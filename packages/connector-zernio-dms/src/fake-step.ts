// A fake Workflow step for the connector's suites (CHN1126): what Cloudflare's `step` does that a plain call does not. Every result must survive a JSON round trip unchanged and `structuredClone` (invariant 7); a step name is used once per
// instance (Cloudflare caches by name); `do` and `sleep` are counted, and `retries` is what each step's config allows. Not part of the shipped package.
import { isDeepStrictEqual } from 'node:util'

export interface FakeStepOptions {
  /** Runs each step's body twice and keeps the second result, as a retry after a lost result would. */
  retryOnce?: boolean
}

export function createFakeStep(options: FakeStepOptions = {}) {
  const names = new Set<string>()
  const log: Array<{ kind: 'do' | 'sleep'; name: string; ms?: number; retries: number }> = []
  const use = (name: string): void => {
    if (names.has(name)) throw new Error(`the step name ${name} was used twice in one instance`)
    names.add(name)
  }
  const step = {
    async do<T>(name: string, a: unknown, b?: unknown): Promise<T> {
      use(name)
      const config = (typeof a === 'function' ? {} : a) as { retries?: { limit?: number } }
      const fn = (typeof a === 'function' ? a : b) as () => Promise<T>
      log.push({ kind: 'do', name, retries: config.retries?.limit ?? 5 })
      let result = await fn()
      if (options.retryOnce === true) result = await fn()
      if (
        result !== undefined &&
        !(
          isDeepStrictEqual(JSON.parse(JSON.stringify(result)), result) &&
          isDeepStrictEqual(structuredClone(result), result)
        )
      )
        throw new Error(`the step ${name} returned something that is not plain data`)
      return result
    },
    async sleep(name: string, ms: number): Promise<void> {
      use(name)
      log.push({ kind: 'sleep', name, ms, retries: 0 })
    },
  }
  return {
    step,
    log,
    /** Counted steps, retries included at their configured worst case. */
    worstCase: () => log.reduce((n, s) => n + 1 + s.retries, 0),
    sleeps: () => log.filter((s) => s.kind === 'sleep').map((s) => s.ms as number),
    names: () => log.map((s) => s.name),
  }
}
export type FakeStep = ReturnType<typeof createFakeStep>
