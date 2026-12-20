import { sql, type SqlBool } from 'kysely'
import {
  UnitDriftError,
  appliedPrev,
  assertStep,
  bind,
  codecs,
  readMaybe,
  step,
  unit,
  type Found,
  type PreparedOperation,
  type QueryContext,
  type Row,
  type Unit,
} from '@vibase/storage'
import { ApiError } from '../errors.js'
import { operationOf, type Program } from '../identity/program.js'
import { eventStatement } from '../outbox.js'
import { afterOf, columnsOf, receipt } from '../storage/crud.js'
import type { PreparedEnv } from '../storage/definition.js'
import { agents } from '../resources/agents.js'
import { forms } from '../resources/forms.js'

/**
 * Captured forms ([[API1092]], [[API1087]] D31): forms with `intake = 'none'`, which no website can post to. They exist so an inbound webhook's capture ([[API1097]]) has a form to be the source of a submission, found or made by the
 * name it carries. This module is the find-or-create as a program part a caller composes into its own unit (as `formUnitProgram` composes `recordMessages`): nothing in production calls it until `inbound_webhooks.capture`.
 */

/** The form's id (also its agent's) and whether this unit created it. */
export interface CapturedFormResult {
  id: string
  created: boolean
}

const READ = 'captured_form:match'

/** The live form of the name as the program's plan read it: `null` when there is none. A caller composing the program checks its own assumption against this. */
export const plannedForm = (found: Found): { id: string; intake: string } | null => {
  const row = found.maybe(READ)
  return row ? { id: String(row.id), intake: String(row.intake) } : null
}
const MAX_NAME = 200

/** The name as the program uses it: trimmed, 1 to 200 characters (`400 validation_error` otherwise). */
export function capturedFormName(raw: string): string {
  const name = raw.trim()
  if (name.length < 1 || name.length > MAX_NAME)
    throw new ApiError(400, 'validation_error', `a form name is 1 to ${MAX_NAME} characters after trimming`)
  return name
}

const liveNamed = (qc: QueryContext, name: string) =>
  sql<SqlBool>`${sql.ref('forms.name')} = ${bind(qc, 'text', name)} collate nocase and ${sql.ref('forms.deleted_at')} is null`

const nameExists = (name: string, id: unknown): ApiError =>
  new ApiError(409, 'form_name_exists', `a form named ${name} already exists (${String(id)})`)

/**
 * Finds the live captured form named `rawName` (matched `COLLATE NOCASE` after trimming, the stored name untouched), or creates it: in one unit the principal, the keyless `agents` row and `agent.created`, then the form
 * (`intake = 'none'`, the name as written trimmed, no public id, no mapping) and `form.created`, `created_by` the calling principal. `forms.create`'s unit, without the browser fields; not `forms.create` and no `forms:write` (D31).
 *
 * Race-safe in SQL: every statement of a creation is gated on the live name still being absent at commit (the principal's insert) and then on the previous statement having applied, so two concurrent first creations leave one form
 * and one `form.created`, and the loser applies nothing; its result step reads the winner's row (invariant 3: no error is caught inside a transaction). A live browser form of the name is never matched: `409 form_name_exists`
 * naming it when it was there at plan time (nothing written); one that arrived between plan and commit leaves the unit applying nothing and ends in a `UnitDriftError`, so the caller's retry (planning again, as the form capture's
 * does) answers the 409. A reused form is asserted live and unrenamed at commit, so a delete or rename between plan and commit is drift.
 *
 * `decode` answers `{ id, created }`; `created` is false for the loser of a race. The unit's `events` receipts are the plan's: a loser's are not written, so a composing caller trusts `created`, not the receipts. A caller that composes
 * steps after this one (the capture) names `id`, which for a reused form is known at plan time and for a new one is the unit's own; it must not run those steps when `created` was lost to a race (its reads see the winner at the retry).
 */
export function capturedFormProgram(
  env: PreparedEnv,
  rawName: string,
  /** The id a created form takes, when the caller has planned its own steps around it (the capture, [[API1097]]). Default: a new one. */
  planned?: string,
): Program<CapturedFormResult> {
  const name = capturedFormName(rawName)
  const id = planned ?? env.newId()
  const agentEventId = env.newId()
  const formEventId = env.newId()
  const at = codecs.timestamp.write(env.now)
  return {
    reads(qc) {
      return {
        [READ]: readMaybe(
          qc.db.selectFrom('forms').select(['forms.id', 'forms.intake']).where(liveNamed(qc, name)).limit(1),
        ),
      }
    },
    build(found, qc): Unit<CapturedFormResult> {
      const match = found.maybe(READ)
      if (match) {
        if (match.intake !== 'none') throw nameExists(name, match.id)
        const matchId = String(match.id)
        return unit({
          steps: [
            assertStep(
              qc,
              sql<SqlBool>`exists (select 1 from "forms" where "forms"."id" = ${bind(qc, 'uuid', matchId)} and "forms"."intake" = 'none' and ${liveNamed(qc, name)})`,
            ),
          ],
          events: [],
          decode: () => ({ id: matchId, created: false }),
        })
      }
      const actor = env.actor.id
      const absent = sql<SqlBool>`not exists (select 1 from "forms" where ${liveNamed(qc, name)})`
      const applied = appliedPrev(qc)
      return unit({
        steps: [
          step(
            sql`insert into "principals" ("id", "kind", "created_at") select ${bind(qc, 'uuid', id)}, 'agent', ${bind(qc, 'timestamp', at)} where ${absent}`.compile(
              qc.db,
            ),
            'first-mutation',
          ),
          step(
            sql`insert into "agents" ("id", "created_at", "updated_at", "name", "scopes", "disabled_at", "created_by")
              select ${bind(qc, 'uuid', id)}, ${bind(qc, 'timestamp', at)}, ${bind(qc, 'timestamp', at)}, ${bind(qc, 'text', name)}, ${bind(qc, 'json', '[]')}, null, ${bind(qc, 'uuid', actor)}
              where ${applied}`.compile(qc.db),
          ),
          step(
            eventStatement(qc, {
              id: agentEventId,
              at,
              actorId: actor,
              type: 'agent.created',
              resourceType: 'agent',
              resourceId: id,
              before: null,
              after: { table: 'agents', columns: columnsOf(agents) },
            }),
            'first-event',
          ),
          step(
            sql`insert into "forms" ("id", "created_at", "updated_at", "created_by", "name", "intake", "public_id", "enabled", "email_field", "phone_field", "name_field", "consent_text", "challenge")
              select ${bind(qc, 'uuid', id)}, ${bind(qc, 'timestamp', at)}, ${bind(qc, 'timestamp', at)}, ${bind(qc, 'uuid', actor)}, ${bind(qc, 'text', name)}, 'none', null, 1, null, null, null, null, 'none'
              where ${applied}
              on conflict do nothing`.compile(qc.db),
          ),
          step(
            eventStatement(qc, {
              id: formEventId,
              at,
              actorId: actor,
              type: 'form.created',
              resourceType: 'form',
              resourceId: id,
              before: null,
              after: afterOf(forms),
            }),
          ),
          step(
            qc.db.selectFrom('forms').select(['forms.id', 'forms.intake']).where(liveNamed(qc, name)).limit(1),
            'result',
          ),
        ],
        events: [receipt(agents, agentEventId, 'created', id), receipt(forms, formEventId, 'created', id)],
        decode: (rows: readonly Row[]) => {
          const row = rows[0]
          if (!row) throw new UnitDriftError('forms.find_or_create_captured')
          // A browser form took the name between plan and commit: this unit applied nothing. A drift, so the caller's retry plans again and answers `409 form_name_exists` from its own read (a decode error would be wrapped as a committed-but-invalid result).
          if (row.intake !== 'none') throw new UnitDriftError('forms.find_or_create_captured')
          return { id: String(row.id), created: row.id === id }
        },
      })
    },
  }
}

/**
 * The program as a prepared operation of its own: the seam the tests drive it through (1092.10). Not in the operation registry: no route, tool or scope reaches it.
 */
export const findOrCreateCapturedForm = (env: PreparedEnv, name: string): PreparedOperation<CapturedFormResult> =>
  operationOf('forms.find_or_create_captured', capturedFormProgram(env, name))
