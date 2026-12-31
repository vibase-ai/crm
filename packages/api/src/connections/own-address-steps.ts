// The own identity of a connection's address inside a connection unit ([[CHN1069]] D12, [[CHN1163]] D29): the connect unit and `connections.update` both write it through `ensureOwnProgram` (created own if none, an address on a contact moved to
// own, an own one reused), each statement the program emits kept and its event asserted at commit, so a stale plan aborts as drift instead of changing the connection without the identity event.
import { sql, type SqlBool } from 'kysely'
import { Found, assertStep, type EventReceipt, type QueryContext, type Read, type Step } from '@vibase/storage'
import type { EnsureOwnResult } from '../identity/resolve.js'
import type { Program } from '../identity/program.js'

const bare = (s: Step): Step => ({ query: s.query, ...(s.expect ? { expect: s.expect } : {}) })
const eventExists = (id: string) => sql<SqlBool>`exists (select 1 from "events" where "events"."id" = ${id})`

/** The program's reads, under `prefix` so they sit beside the unit's own. */
export const ownAddressReads = (
  program: Program<EnsureOwnResult>,
  qc: QueryContext,
  prefix: string,
): Record<string, Read> =>
  Object.fromEntries(Object.entries(program.reads(qc)).map(([k, v]) => [`${prefix}${k}`, v])) as Record<string, Read>

/** The program's statements (its own result select is not the unit's) and the events it emits, each asserted at commit. */
export function ownAddressSteps(
  program: Program<EnsureOwnResult>,
  qc: QueryContext,
  found: Found,
  prefix: string,
): { steps: Step[]; events: EventReceipt[] } {
  const keys = Object.keys(program.reads(qc))
  const built = program.build(Found.ofRows(Object.fromEntries(keys.map((k) => [k, found.all(`${prefix}${k}`)]))), qc)
  const steps: Step[] = built.steps.filter((s) => s.label !== 'result').map(bare)
  const events: EventReceipt[] = []
  for (const e of built.events) {
    events.push(e)
    // A stale plan (the identity changed since the read) skips its event: abort as drift rather than write without it.
    steps.push(assertStep(qc, eventExists(e.id)))
  }
  return { steps, events }
}
