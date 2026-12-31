// The connector connect unit ([[CHN1069]] D12, 1066.23, [[CHN211]] D7): everything a connector's connect writes to the CRM database, as ONE prepared unit acting as the person: the own identity of the address, the connection (its connector and
// capabilities), the provider's row in `connection_providers` and `connection.created`. `connections.create` runs it in `create` mode (an account that is connected is `409 already_connected`); the OAuth callback runs it in `connect` mode, where a
// live connection of the same connector and account is RECONNECTED instead: its credential was replaced before the unit (the callback does that), and the unit sets `status` `active`, `owner_id` the reconnecting person ([[CHN5]] D31), the new
// `capabilities` and emits `connection.updated`. The unit's guards are commit-time assertions (`NOT EXISTS`, invariant 3), so a writer between the plan and the commit aborts it as drift and a second plan reads the winner and refuses with its code.
import { sql, type SqlBool } from 'kysely'
import {
  Found,
  UnitDriftError,
  assertStep,
  codecs,
  defineOperation,
  readMaybe,
  step,
  ts,
  unit,
  type EventReceipt,
  type PreparedOperation,
  type Step,
} from '@vibase/storage'
import { ApiError } from '../errors.js'
import { ensureOwnProgram } from '../identity/resolve.js'
import { eventStatement } from '../outbox.js'
import { connections, type ConnectionRecord } from '../resources/connections.js'
import { afterOf, receipt, resultStep, selectRecord, toRecord } from '../storage/crud.js'
import type { PreparedEnv } from '../storage/definition.js'
import { captureOwners, identityOfAddress, noCaptureOwner } from './capture-owner.js'
import { unfinishedPurge } from './connect.js'
import { contactCreationOf, type InstalledConnector } from './installed.js'

export interface ConnectorUnitInput {
  installed: InstalledConnector
  /** The kind of the connector's address (`email` or `phone`). */
  kind: 'email' | 'phone'
  /** The connection's own address, normalised. */
  address: string
  /** The provider's id for the account, as the connector answered it. */
  account_id: string
  /** What the connection can do: the connector's answer, a subset of what was asked. */
  capabilities: readonly string[]
  /** The id of the connection: a new id, or in `connect` mode the live connection's, the one the credential was stored under. A live row with another id is drift. */
  connection_id: string
  /** `create`: `connections.create`, which refuses a connected account. `connect`: the OAuth callback, which reconnects a live connection of this connector. */
  mode: 'create' | 'connect'
}

export interface ConnectorUnitDone {
  record: ConnectionRecord
  /** False when a live connection was reconnected. */
  created: boolean
}

const EXISTING = 'connect:existing'
const PURGE = 'connect:purge'
const OWNER = 'connect:owner'
const sub = (key: string): string => `connect:a:${key}`
const bare = (s: Step): Step => ({ query: s.query, ...(s.expect ? { expect: s.expect } : {}) })
const eventExists = (id: string) => sql<SqlBool>`exists (select 1 from "events" where "events"."id" = ${id})`

/** The connect unit; `finish` maps what it committed to the operation's value. */
export function connectorUnit<T>(
  env: PreparedEnv,
  input: ConnectorUnitInput,
  finish: (done: ConnectorUnitDone) => T,
): PreparedOperation<T> {
  const { installed, kind, address, account_id } = input
  const actor = env.actor.id
  const at = codecs.timestamp.write(env.now)
  const provider = installed.provider.id
  const capabilities = [...input.capabilities]
  const capture = capabilities.includes('capture')
  const eventId = env.newId()
  const ownProgram = ensureOwnProgram(env, { kind, value: address })
  const reconnecting = input.mode === 'connect'
  return defineOperation<T>({
    name: reconnecting ? 'connections.connect_connector' : 'connections.create',
    mutates: true,
    reads: (qc) => ({
      [EXISTING]: readMaybe(
        selectRecord(connections, qc, env, undefined, { derived: false })
          .where('connections.provider', '=', provider as never)
          .where('connections.account_id', '=', account_id as never)
          .select(ts.exact(qc, 'connections.updated_at').as('__stamp')),
      ),
      [PURGE]: readMaybe(unfinishedPurge(qc, account_id, provider).limit(1)),
      // [[CHN211]] D7: a reconnect's own connection captures the address already and does not count.
      ...(capture
        ? {
            [OWNER]: readMaybe(
              captureOwners(qc, address, provider, 'any', kind, reconnecting ? input.connection_id : undefined).limit(
                1,
              ),
            ),
          }
        : {}),
      ...Object.fromEntries(Object.entries(ownProgram.reads(qc)).map(([k, v]) => [sub(k), v])),
    }),
    build: (found, qc) => {
      const row = found.maybe(EXISTING)
      if (row) {
        const live = String(row.id)
        if (!reconnecting || String(row.connector) !== installed.id)
          throw new ApiError(409, 'already_connected', `this account is already connected (connection ${live})`)
        // The live row is not the one the credential was stored under (another connect of this account committed in between).
        if (live !== input.connection_id) throw new UnitDriftError('connections.connect_connector')
      }
      if (found.maybe(PURGE))
        throw new ApiError(
          409,
          'purge_in_progress',
          'a purge of this account is not finished; connect it again once it has',
        )
      const owner = capture ? found.maybe(OWNER) : null
      if (owner) {
        const by =
          owner.connector === null
            ? 'a google connection'
            : `a ${String(owner.provider)} connection (connector ${String(owner.connector)})`
        throw new ApiError(
          409,
          'capture_owned',
          `${address} is already captured by ${by} (${String(owner.id)}); connect again without capture, or disconnect it first`,
        )
      }
      const events: EventReceipt[] = []
      const steps: Step[] = [
        // Asserted at commit: a purge queued, or the account connected, since the plan aborts the whole unit as drift.
        assertStep(qc, sql<SqlBool>`not exists ${unfinishedPurge(qc, account_id, provider)}`),
      ]
      // 1. The own identity: the program's statements and its event; its result select is not ours.
      const built = ownProgram.build(
        Found.ofRows(Object.fromEntries(Object.keys(ownProgram.reads(qc)).map((k) => [k, found.all(sub(k))]))),
        qc,
      )
      steps.push(...built.steps.filter((s) => s.label !== 'result').map(bare))
      for (const e of built.events) {
        events.push(e)
        // A stale plan (the identity changed since the read) skips its event: abort as drift rather than connect without it.
        steps.push(assertStep(qc, eventExists(e.id)))
      }
      if (!row)
        steps.push(
          assertStep(
            qc,
            sql<SqlBool>`not exists (select 1 from "connections" where "connections"."provider" = ${provider} and "connections"."account_id" = ${account_id} and "connections"."deleted_at" is null)`,
          ),
        )
      if (capture)
        steps.push(
          assertStep(
            qc,
            noCaptureOwner(qc, address, provider, 'any', kind, reconnecting ? input.connection_id : undefined),
          ),
        )
      // 2. The provider's row (the one runtime writer of a reference table, D11), then the connection; neither provider row nor identity emits an event of its own.
      steps.push(
        bare(
          step(
            qc.db
              .insertInto('connection_providers')
              .values({ provider })
              .onConflict((oc) => oc.column('provider').doNothing()),
          ),
        ),
      )
      const id = row ? String(row.id) : input.connection_id
      if (!row) {
        steps.push(
          step(
            qc.db.insertInto('connections').values({
              id,
              created_at: at,
              updated_at: at,
              created_by: actor,
              provider,
              connector: installed.id,
              capabilities,
              account_id,
              identity_id: identityOfAddress(address, kind) as never,
              owner_id: actor,
              status: 'active',
              granted_scopes: [],
              connected_at: at,
              exclude_group_addresses: true,
              exclude_personal_domains: true,
              contact_creation: contactCreationOf(installed),
            }),
            'first-mutation',
          ),
          step(
            eventStatement(qc, {
              id: eventId,
              at,
              actorId: actor,
              type: 'connection.created',
              resourceType: 'connection',
              resourceId: id,
              before: null,
              after: afterOf(connections),
            }),
            'first-event',
          ),
        )
      } else {
        const { __stamp, ...rest } = row as Record<string, unknown>
        const before = toRecord(connections, rest as never)
        steps.push(
          step(
            qc.db
              .updateTable('connections')
              .set({
                owner_id: actor,
                status: 'active',
                capabilities,
                connected_at: at,
                updated_at: at,
                identity_id: identityOfAddress(address, kind) as never,
              })
              .where('connections.id', '=', id)
              .where('connections.deleted_at', 'is', null)
              .where(sql<SqlBool>`${ts.exact(qc, 'connections.updated_at')} = ${String(__stamp)}`),
            'first-mutation',
            { expect: 'affected' },
          ),
          step(
            eventStatement(qc, {
              id: eventId,
              at,
              actorId: actor,
              type: 'connection.updated',
              resourceType: 'connection',
              resourceId: id,
              before,
              after: afterOf(connections),
            }),
            'first-event',
          ),
          // [[CHN1150]] D5: the reconnect clears the reason a connector stored (`host.setStatus`) with the status, on every stream row, as the Google callback does (`connect.ts`).
          step(
            qc.db
              .updateTable('connection_sync_streams')
              .set({ last_error_code: null, last_error_at: null })
              .where('connection_id', '=', id),
          ),
        )
      }
      steps.push(resultStep(connections, qc, env, id, eventId))
      events.push(receipt(connections, eventId, row ? 'updated' : 'created', id))
      return unit({
        steps,
        events,
        decode: (rows) => {
          if (rows.length === 0)
            throw new UnitDriftError(reconnecting ? 'connections.connect_connector' : 'connections.create')
          return finish({ record: toRecord(connections, rows[0]!), created: !row })
        },
      })
    },
  })
}
