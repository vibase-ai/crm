import { sql, type SqlBool } from 'kysely'
import { z } from 'zod'
import {
  UnitDriftError,
  assertStep,
  codecs,
  defineOperation,
  readAll,
  readMaybe,
  step,
  ts,
  unit,
  type PreparedOperation,
  type Step,
} from '@vibase/storage'
import { eventStatement } from '../outbox.js'
import { blockedSenders } from '../resources/blocked-senders.js'
import { connections, type ConnectionRecord } from '../resources/connections.js'
import { parseInput } from '../resources/define.js'
import { CONNECTION_PROVIDERS, CONNECTOR_CAPABILITIES } from '../vocabularies.js'
import { afterOf, beforeRead, receipt, resultStep, selectRecord, toRecord } from '../storage/crud.js'
import { SCALAR_SETTINGS, parseCaptureUpdate, updateBody } from './capture-input.js'
import { captureOwners, identityOfAddress, noCaptureOwner } from './capture-owner.js'
import { ownAddressReads, ownAddressSteps } from './own-address-steps.js'
import { ensureOwnProgram } from '../identity/resolve.js'
import { stopWatch } from '../channels/gmail/watch.js'
import { ApiError } from '../errors.js'
import type { TenantOperation } from '../registry.js'
import type { GmailConfig } from './config.js'
import { authorizeConnector, type ConnectorOAuthRuntime } from './connector-oauth.js'
import { connectionCreateOperation } from './create.js'
import { addressKindOf, type InstalledConnector } from './installed.js'
import type { CredentialStore } from './credential-store.js'
import type { GmailUse } from './gmail-loader.js'
import { GOOGLE_ENDPOINTS, buildAuthorizeUrl, type GoogleEndpoints } from './google.js'
import { pkceChallenge, pkceVerifier, signState } from './state.js'
import type { ConnectorHostApi } from '../connectors/host.js'
import { instanceId, type GmailSyncInstances } from '../sync/request.js'
import { MAIL_STREAM } from '../sync/streams.js'

/** What the registry needs of the Gmail surface: the configuration of each use (a null `config`: unconfigured, D58) and Google's endpoints. */
export interface ConnectionsRuntime {
  /** [[CHN737]] D5: asked by each use of an operation, never kept. `push` is the effective push configuration ([[CHN5]] D87), null when push is off: `connections.delete` stops the watch only when it is set. */
  load: () => Promise<GmailUse>
  endpoints?: GoogleEndpoints
  /** The `GMAIL_SYNC` Workflow binding ([[CHN141]] D75). Absent: `connections.sync` answers `501 provider_not_configured`. */
  instances?: GmailSyncInstances
  /** The `fetch` and Gmail base of the stop call, as the rest of the surface. */
  fetch?: typeof fetch
  gmailBaseUrl?: string
}

/** [[CHN5]] D9: the state outlives the person's visit to Google's consent screen by ten minutes. */
export const STATE_TTL_MS = 10 * 60_000
export const CALLBACK_PATH = '/oauth/callback/google'

/** The redirect URI of authorize and callback alike ([[CHN5]] D57): `PUBLIC_BASE_URL`, or the request's own origin when it is unset. */
export const redirectUriOf = (config: GmailConfig, origin: string | undefined): string | null => {
  const base = config.publicBaseUrl ?? origin
  return base ? `${base}${CALLBACK_PATH}` : null
}

// One object, not a union: the SDK's generator takes an object request body ([[DX603]] D5). Exactly one of `provider` and `connector` is given; `prepare` refuses any other combination.
const body = z.strictObject({
  provider: z
    .literal(CONNECTION_PROVIDERS)
    .optional()
    .describe('Connects a Gmail mailbox: `google`. Give this or `connector`, not both.'),
  connector: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      'An installed connector that connects through the browser, as `schema.get` lists it under connectors (its `connect` is `oauth`). Give this or `provider`, not both.',
    ),
  capabilities: z
    .array(z.enum(CONNECTOR_CAPABILITIES))
    .min(1)
    .optional()
    .describe(
      'With `connector`: what the connection should do, a non-empty subset of what the connector offers. Default: everything it offers.',
    ),
})
const response = z.object({
  authorize_url: z
    .string()
    .describe(
      "Open this URL in a browser: the provider's consent screen. Vibase records the connection when the provider sends the person back.",
    ),
  expires_at: z.string().describe('When the link stops working (ten minutes).'),
})

/** The stored `capabilities` is JSON text on a raw read; a connector connection always has the array. */
const capabilitiesOf = (stored: unknown): string[] => {
  const v = typeof stored === 'string' ? (JSON.parse(stored) as unknown) : stored
  return Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string') : []
}

const syncParams = z.strictObject({ id: z.uuid() })
const syncResponse = z.object({
  requested_at: z
    .string()
    .describe(
      'When the request was recorded. The mailbox is read by a background run that starts now; read connections.get for last_synced_at and last_error_code.',
    ),
})

const updateParams = z.strictObject({ id: z.uuid() })
const ADDRESS_IDENTITY = 'address:identity'
const ADDRESS_OWNER = 'address:owner'
const ADDRESS_SUB = 'address:own:'

const readOnly = <T>(name: string, value: T): PreparedOperation<T> =>
  defineOperation<T>({
    name,
    mutates: false,
    reads: () => ({}),
    build: () => unit({ steps: [], events: [], decode: () => value }),
  })

/**
 * The hand-written connection operations ([[CHN5]] D9, D20, D58): `connections.authorize`. The registry carries it whatever the
 * configuration (the CLI and MCP tool lists must not change per deployment); an unconfigured deployment answers `501 provider_not_configured`.
 */
export function connectionOperations(
  runtime: ConnectionsRuntime | null,
  connectors: readonly InstalledConnector[] = [],
  hostFor?: (connector: InstalledConnector) => ConnectorHostApi,
  connectorOAuth?: ConnectorOAuthRuntime,
): TenantOperation[] {
  return [
    connectionCreateOperation(connectors, hostFor),
    {
      kind: 'tenant',
      surface: 'meta',
      name: 'connections.authorize',
      summary: "Start connecting an account: returns the provider's consent URL to open in a browser",
      description:
        "Human only: a person connects their own account, because someone has to be at the provider's consent screen. Body { provider: 'google' } connects a Gmail mailbox; body { connector, capabilities? } connects an installed connector whose connect is oauth in schema.get (capabilities default to all it offers). The URL is valid for ten minutes. When the person has consented, the provider sends the browser back to Vibase, which records the connection, its encrypted credential and the address as an own identity (a person who connects the same account again reconnects it: the credential is replaced and the connection becomes active); nothing is read from the mailbox yet. Answers 501 provider_not_configured when the deployment has no OAuth client (Google) or no OAUTH_STATE_SECRET and CREDENTIALS_KEY (a connector); for a connector also 404 connector_not_installed, 422 authorize_unsupported for a connector that connects with connections.create, 422 capability_not_offered, 422 with the connector's own code when it refuses (for example settings_missing), and 502 connector_failed when it gives no valid answer. 403 user_required for an agent.",
      tags: ['connections'],
      method: 'post',
      path: '/connections/authorize',
      scope: { resource: 'connections', action: 'write' },
      proposal: { eligible: false, reason: "connecting a mailbox needs a person at the provider's consent screen" },
      validation: 'adapter',
      d1Only: true,
      request: { body },
      response: { status: 200, schema: response },
      prepare: async (env, input) => {
        // Agents never connect (an API key is an agent): the scope is not grantable to them, and this holds even if one were handed it.
        if (env.actor.kind !== 'user')
          throw new ApiError(403, 'user_required', 'connecting a mailbox needs a signed-in person')
        const asked = input.body as z.infer<typeof body>
        // [[CHN211]] D4: `{ provider: 'google' }` as it was, or `{ connector, capabilities? }`; never both, never neither, and capabilities only with a connector.
        if ((asked.provider === undefined) === (asked.connector === undefined))
          throw new ApiError(400, 'validation_error', 'give provider (google) or connector, one of the two')
        if (asked.provider !== undefined && asked.capabilities !== undefined)
          throw new ApiError(400, 'validation_error', 'capabilities go with a connector')
        if (asked.connector !== undefined)
          return readOnly(
            'connections.authorize',
            await authorizeConnector(
              env,
              { connector: asked.connector, capabilities: asked.capabilities, origin: input.origin },
              { connectors, hostFor, oauth: connectorOAuth },
            ),
          )
        const config = (await runtime?.load())?.config
        if (!config) throw new ApiError(501, 'provider_not_configured', 'Google is not configured on this deployment')
        const redirectUri = redirectUriOf(config, input.origin)
        if (!redirectUri)
          throw new ApiError(501, 'provider_not_configured', 'PUBLIC_BASE_URL is not set and the request has no origin')
        const nonce = btoa(String.fromCharCode(...env.randomBytes(16)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '')
        const expiresAt = env.now.getTime() + STATE_TTL_MS
        const state = await signState(config.stateSecret, { user_id: env.actor.id, nonce, expires_at: expiresAt })
        const challenge = await pkceChallenge(await pkceVerifier(config.stateSecret, nonce))
        return readOnly('connections.authorize', {
          authorize_url: buildAuthorizeUrl({
            endpoints: runtime?.endpoints ?? GOOGLE_ENDPOINTS,
            clientId: config.clientId,
            redirectUri,
            state,
            challenge,
          }),
          expires_at: new Date(expiresAt).toISOString(),
        })
      },
    },
    {
      kind: 'tenant',
      surface: 'meta',
      name: 'connections.update',
      summary:
        "Change a connection's settings: which mail labels and calendar events are captured, who is blocked, who becomes a contact, and an Outlook connection's address",
      description:
        "Human only, and only the connection's owner: send any of capture_labels, blocked_senders, exclude_group_addresses, exclude_personal_domains and contact_creation (mail), and capture_private_events, capture_internal_events and capture_events_without_contact (Google Calendar events, all false by default); a list replaces the whole list and a field you leave out is untouched; blocked_senders is the mailbox's own entries (rows of blocked_senders with this connection_id): an entry kept stays, one removed is lifted, one added is created, each with its event, and anyone who reads blocked senders can see them. Answers 200 with the connection record. Works on a connection that needs a reconnect too. A connector's connection addressed by email (Outlook) also takes address, the mailbox's own address when the provider reports another one: it becomes the connection's own identity, sends leave from it, and a reconnect keeps it; 409 address_not_editable for a Google connection or a connection addressed by a phone number, 409 capture_owned when another live connection of the same provider that captures already holds the address, 400 validation_error for a malformed one. Anything not listed (owner, status, provider) is refused with 400. 403 user_required for an agent; 404 for an unknown or disconnected connection; 403 not_connection_owner for someone else's. Example: vibase connections update <id> --contact-creation sent --capture-labels '[\"INBOX\",\"Label_1\"]'",
      tags: ['connections'],
      method: 'patch',
      path: '/connections/{id}',
      scope: { resource: 'connections', action: 'write' },
      proposal: {
        eligible: false,
        reason: "changing a connection's settings is its owner's call and is not proposable",
      },
      validation: 'handler',
      d1Only: true,
      // A unit that drifted (the connection disconnected or handed to another owner since the plan read) is planned afresh: the second plan reads the newer state and refuses with its 404 or 403 ([[CHN409]] P3).
      replanOnDrift: true,
      request: { params: updateParams, body: updateBody },
      response: { status: 200, schema: connections.record },
      prepare: (env, input) => {
        // Refusal order ([[CHN406]] D6): the scope and `d1Only` are checked before `prepare`; then who, then the body, then the connection (404), then its owner (403).
        if (env.actor.kind !== 'user')
          throw new ApiError(403, 'user_required', "changing a mailbox's settings needs a signed-in person")
        const id = String(parseInput(updateParams, input.params).id).toLowerCase()
        const change = parseCaptureUpdate(input.body)
        // [[CHN1163]] D29: the correction's own identity. Its kind is email (a phone-addressed connection refuses it in `build`, once the connection is read).
        const address = change.address
        const ownProgram = address === undefined ? null : ensureOwnProgram(env, { kind: 'email', value: address })
        const actor = env.actor.id
        const eventId = env.newId()
        const at = codecs.timestamp.write(env.now)
        return defineOperation<ConnectionRecord>({
          name: 'connections.update',
          mutates: true,
          reads: (qc) => ({
            before: beforeRead(connections, qc, env, id),
            ...(address !== undefined && ownProgram
              ? {
                  [ADDRESS_IDENTITY]: readMaybe(
                    qc.db
                      .selectFrom('identities')
                      .select('identities.id')
                      .where('identities.kind', '=', 'email' as never)
                      .where('identities.value', '=', address as never)
                      .where('identities.deleted_at', 'is', null),
                  ),
                  // The connection's own provider, as a subquery: the plan has not read the connection yet (D25: an email address is owned per provider).
                  [ADDRESS_OWNER]: readMaybe(
                    captureOwners(
                      qc,
                      address,
                      sql<string>`(select "connections"."provider" from "connections" where "connections"."id" = ${id})`,
                      'any',
                      'email',
                      id,
                    ).limit(1),
                  ),
                  ...ownAddressReads(ownProgram, qc, ADDRESS_SUB),
                }
              : {}),
            // The connection's live blocked-sender rows, the base of the diff ([[CORE817]] 817.9).
            ...(change.blocked_senders
              ? {
                  blocked: readAll(
                    selectRecord(blockedSenders, qc, env).where('blocked_senders.connection_id', '=', id as never),
                  ),
                }
              : {}),
          }),
          build: (found, qc) => {
            const row = found.maybe('before')
            if (!row) throw new ApiError(404, 'not_found', 'connection not found')
            const { __stamp, ...rest } = row as Record<string, unknown>
            const before = toRecord(connections, rest)
            if (before.owner_id !== actor)
              throw new ApiError(403, 'not_connection_owner', "only the connection's owner can change its settings")
            // The row as read: still live, still the actor's, untouched since. Used by the commit-time assertion and the final UPDATE alike (P3).
            const unchanged = <Q extends { where: (e: any) => Q }>(q: Q): Q =>
              q
                .where(sql<SqlBool>`${sql.ref('connections.id')} = ${id}`)
                .where(sql<SqlBool>`${sql.ref('connections.deleted_at')} is null`)
                .where(sql<SqlBool>`${sql.ref('connections.owner_id')} = ${actor}`)
                .where(sql<SqlBool>`${ts.exact(qc, 'connections.updated_at')} = ${String(__stamp)}`)
            const writes: Step[] = []
            const events: ReturnType<typeof receipt>[] = []
            // [[CHN1163]] D29: the address correction, after the owner check (the order of CHN406 D6 stands) and before any write.
            let moveIdentity = false
            if (address !== undefined && ownProgram) {
              const installed = connectors.find((c) => c.id === before.connector)
              if (before.connector === null)
                throw new ApiError(
                  409,
                  'address_not_editable',
                  "a Google connection's address is its Google account's and cannot be changed",
                )
              if (!installed || addressKindOf(installed) !== 'email')
                throw new ApiError(
                  409,
                  'address_not_editable',
                  'only the address of a connection addressed by email can be changed',
                )
              const held = found.maybe(ADDRESS_IDENTITY)
              moveIdentity = !held || String(held.id) !== before.identity_id
              if (moveIdentity) {
                const capturing = (before.capabilities ?? []).includes('capture')
                const owner = capturing ? found.maybe(ADDRESS_OWNER) : null
                if (owner)
                  throw new ApiError(
                    409,
                    'capture_owned',
                    `${address} is already captured by a ${String(owner.provider)} connection (${String(owner.id)}); disconnect it first, or pick another address`,
                  )
                const own = ownAddressSteps(ownProgram, qc, found, ADDRESS_SUB)
                writes.push(...own.steps)
                events.push(...own.events)
                // The capture guard at commit: another connection of the provider that captures the address aborts the unit as drift (invariant 3).
                if (capturing)
                  writes.push(
                    assertStep(
                      qc,
                      noCaptureOwner(
                        qc,
                        address,
                        sql<string>`(select "connections"."provider" from "connections" where "connections"."id" = ${id})`,
                        'any',
                        'email',
                        id,
                      ),
                    ),
                  )
              }
            }
            if (change.capture_labels) {
              writes.push(step(qc.db.deleteFrom('connection_capture_labels').where('connection_id', '=', id)))
              for (const label_id of change.capture_labels)
                writes.push(
                  step(
                    qc.db.insertInto('connection_capture_labels').values({
                      id: env.newId(),
                      connection_id: id,
                      created_at: at,
                      label_id,
                    } as never),
                  ),
                )
            }
            if (change.blocked_senders) {
              // [[CORE817]] 817.9: a diff through blocked_senders' own rows. A kept entry keeps its row and gets no event; a removed one is soft-deleted with blocked_sender.deleted;
              // an added one is a new row (created_by the actor) with blocked_sender.created. Each event statement follows its write, which it reads as `appliedPrev`.
              const key = (e: { kind: unknown; value: unknown }) => `${String(e.kind)}\u0000${String(e.value)}`
              const current = found.all('blocked').map((r) => toRecord(blockedSenders, r))
              const wanted = new Set(change.blocked_senders.map(key))
              const have = new Set(current.map(key))
              for (const old of current.filter((c) => !wanted.has(key(c)))) {
                const eventId = env.newId()
                writes.push(
                  step(
                    qc.db
                      .updateTable('blocked_senders')
                      .set({ deleted_at: at, updated_at: at })
                      .where('blocked_senders.id', '=', old.id)
                      .where('blocked_senders.deleted_at', 'is', null) as never,
                    undefined,
                    { expect: 'affected' },
                  ),
                  step(
                    eventStatement(qc, {
                      id: eventId,
                      at,
                      actorId: actor,
                      type: 'blocked_sender.deleted',
                      resourceType: 'blocked_sender',
                      resourceId: old.id,
                      before: old,
                      after: null,
                    }),
                  ),
                )
                events.push(receipt(blockedSenders, eventId, 'deleted', old.id))
              }
              for (const entry of change.blocked_senders.filter((c) => !have.has(key(c)))) {
                const rowId = env.newId()
                const eventId = env.newId()
                writes.push(
                  step(
                    qc.db.insertInto('blocked_senders').values({
                      id: rowId,
                      connection_id: id,
                      kind: entry.kind,
                      value: entry.value,
                      created_by: actor,
                      created_at: at,
                      updated_at: at,
                    } as never),
                  ),
                  step(
                    eventStatement(qc, {
                      id: eventId,
                      at,
                      actorId: actor,
                      type: 'blocked_sender.created',
                      resourceType: 'blocked_sender',
                      resourceId: rowId,
                      before: null,
                      after: afterOf(blockedSenders),
                    }),
                  ),
                )
                events.push(receipt(blockedSenders, eventId, 'created', rowId))
              }
            }
            const scalars = Object.fromEntries(
              SCALAR_SETTINGS.filter((k) => change[k] !== undefined).map((k) => [k, change[k]]),
            )
            // The UPDATE is the last write, so the event's `appliedPrev` gate reads a statement that always changes one row (a DELETE of no rows would not), and it renders `after` from the rows written above.
            const update = unchanged(
              qc.db.updateTable('connections').set({
                ...scalars,
                ...(moveIdentity && address !== undefined ? { identity_id: identityOfAddress(address) as never } : {}),
                updated_at: at,
              }) as never,
            ) as never
            return unit({
              steps: [
                assertStep(
                  qc,
                  sql<SqlBool>`exists ${unchanged(qc.db.selectFrom('connections').select(sql<number>`1`.as('one')) as never)}`,
                ),
                ...writes,
                step(update, 'first-mutation', { expect: 'affected' }),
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
                resultStep(connections, qc, env, id, eventId),
              ],
              events: [...events, receipt(connections, eventId, 'updated', id)],
              decode: (rows) => {
                if (rows.length === 0) throw new UnitDriftError('connections.update')
                return toRecord(connections, rows[0]!)
              },
            })
          },
        })
      },
    },
    {
      kind: 'tenant',
      surface: 'meta',
      name: 'connections.sync',
      summary: 'Ask Vibase to read a connected mailbox now, instead of waiting for the next scheduled read',
      description:
        "Human only. Records a sync request and starts a background run; answers 202 at once, before anything is read. A Google mailbox is captured by Vibase's own run (a mailbox that has never synced starts with a backfill); a connector's connection is synced by the connector's own run, started through the connector's sync handler. Read connections.get for syncing, last_synced_at (when it finished) and last_error_code (why it did not). 404 for an unknown or disconnected connection; 409 connection_not_syncable for a connection whose connector declares no sync (schema.get lists syncable for each connector); 409 connection_inactive when the connection needs a reconnect (reauth_required or suspended); 501 provider_not_configured when this deployment cannot sync a Google mailbox; 503 sync_unavailable when the request was recorded but the run could not be started.",
      tags: ['connections'],
      method: 'post',
      path: '/connections/{id}/sync',
      scope: { resource: 'connections', action: 'write' },
      proposal: { eligible: false, reason: 'connection and credential operations are not proposable' },
      validation: 'adapter',
      d1Only: true,
      request: { params: syncParams },
      response: { status: 202, schema: syncResponse },
      prepare: async (env, input) => {
        // Refusal order (D75, [[CHN1178]] D4): the scope and `d1Only` are checked before `prepare`; then who, then the connection, then (a Google connection only) configuration, then the connector, then its status.
        if (env.actor.kind !== 'user')
          throw new ApiError(403, 'user_required', 'syncing a mailbox needs a signed-in person')
        const id = (input.params as { id: string }).id
        const at = env.now.toISOString()
        const instance = instanceId(id, env.newId())
        const googleConfigured = async () => !!(await runtime?.load())?.config && !!runtime?.instances
        const configured = await googleConfigured()
        type Out = {
          requested_at: string
          connection_id: string
          instance_id: string
          told: {
            connector: InstalledConnector
            connection: { id: string; account_id: string; capabilities: string[] }
          } | null
        }
        return defineOperation<Out>({
          name: 'connections.sync',
          mutates: true,
          reads: (qc) => ({
            connection: readMaybe(
              qc.db
                .selectFrom('connections')
                .select([
                  'connections.status',
                  'connections.connector',
                  'connections.account_id',
                  'connections.capabilities',
                  'connections.owner_id',
                ])
                .where('connections.id', '=', id)
                .where('connections.deleted_at', 'is', null),
            ),
          }),
          build: (found, qc) => {
            const row = found.maybe('connection')
            if (!row) throw new ApiError(404, 'not_found', 'no such connection')
            let told: Out['told'] = null
            if (row.connector === null) {
              if (!configured)
                throw new ApiError(
                  501,
                  'provider_not_configured',
                  'this deployment cannot sync mailboxes: Google or the sync Workflow is not configured',
                )
            } else {
              const installed = connectors.find((c) => c.id === row.connector)
              // [[CHN1178]] D2: only a connector that declares `sync` is synced on request; one that is not installed has no handler to call.
              if (!installed || typeof installed.sync !== 'function')
                throw new ApiError(
                  409,
                  'connection_not_syncable',
                  "this connection's connector does not sync on request; its own run brings its messages",
                )
              told = {
                connector: installed,
                connection: {
                  id,
                  account_id: String(row.account_id),
                  capabilities: capabilitiesOf(row.capabilities),
                },
              }
            }
            if (row.status !== 'active')
              throw new ApiError(409, 'connection_inactive', 'the connection needs a reconnect before it can sync')
            // `ON CONFLICT`, invariant 3: a connector connection may have no `mail` row yet. Machinery, no event.
            return unit({
              steps: [
                step(
                  qc.db
                    .insertInto('connection_sync_streams')
                    .values({
                      connection_id: id,
                      stream: MAIL_STREAM,
                      sync_requested_at: at,
                      created_by: String(row.owner_id),
                      created_at: at,
                    })
                    .onConflict((oc) => oc.columns(['connection_id', 'stream']).doUpdateSet({ sync_requested_at: at })),
                ),
              ],
              events: [],
              decode: () => ({ requested_at: at, connection_id: id, instance_id: instance, told }),
            })
          },
        })
      },
      // After the request is committed: one instance (Google) or the connector's `sync` (its host bound to it). A failure leaves the request recorded (the cron serves it) and says so.
      after: async (value) => {
        const v = value as {
          requested_at: string
          connection_id: string
          instance_id: string
          told: {
            connector: InstalledConnector
            connection: { id: string; account_id: string; capabilities: string[] }
          } | null
        }
        try {
          if (v.told)
            await (v.told.connector.sync as (c: unknown, h?: unknown) => unknown)(
              v.told.connection,
              hostFor?.(v.told.connector),
            )
          else await runtime!.instances!.create({ id: v.instance_id, params: { connection_id: v.connection_id } })
        } catch (err) {
          console.error(
            `[sync] connections.sync: ${v.told ? `${v.told.connector.id} sync failed` : 'instance not created'}: ${err instanceof Error ? err.name : 'error'}`,
          )
          throw new ApiError(
            503,
            'sync_unavailable',
            'the sync request was recorded but the run could not be started; it will be picked up by the next scheduled read',
          )
        }
        return { requested_at: v.requested_at }
      },
    },
  ]
}

/**
 * `connections.delete` beyond its CRM unit. The generated operation stays as it is; this adds what happens around it. Before the unit, only while push is on: the watch row and the connection's newest
 * credential (asked by each delete, [[CHN737]] D5). In the `after` stage, once the unit has committed: `users.stop` with that credential ([[CHN5]] D91), then every credential of the connection is
 * deleted from the control database ([[CORE758]] D10), whether Gmail is configured or push is on ([[CORE762]] P1). A failure of either is logged, never skips the other and never changes the 204 (P2).
 * `credentials` is null in a composition with no control store: there is nothing to delete and no credential to stop a watch with.
 */
export function withDeleteCleanup(
  op: TenantOperation,
  runtime: ConnectionsRuntime | null,
  credentials: CredentialStore | null,
): TenantOperation {
  if (!credentials) return op
  // The configuration travels from `prepare` to `after` with the stop: one delete is one use of one load ([[CHN737]] P1).
  type Stop = { config: GmailConfig; connectionId: string; ciphertext: string; keyVersion: number }
  type Deleted = { connectionId: string; stop: Stop | null }
  /** The credential the stop will use, read before the unit. A read that fails costs the stop only (P2). */
  const credentialFor = async (id: string) => {
    try {
      return await credentials.newest(id)
    } catch (err) {
      console.warn(
        `[watch] stop failed for deleted connection ${id}: error=${err instanceof Error ? err.name : 'error'}`,
      )
      return null
    }
  }
  return {
    ...op,
    prepare: async (env, input, ctx) => {
      const inner = (await op.prepare(env, input, ctx)) as PreparedOperation<unknown>
      const use = await runtime?.load()
      const id = String((input.params as { id: string }).id).toLowerCase()
      const config = use?.push ? use.config : null
      const credential = config ? await credentialFor(id) : null
      const stop: Stop | null =
        config && credential
          ? { config, connectionId: id, ciphertext: credential.sealed, keyVersion: credential.keyVersion }
          : null
      return defineOperation<Deleted>({
        name: inner.name,
        mutates: true,
        reads: (qc) => ({
          ...inner.reads(qc),
          ...(stop
            ? {
                'stop:watch': readMaybe(
                  qc.db
                    .selectFrom('connection_watches')
                    .select('connection_watches.connection_id')
                    .where('connection_watches.connection_id', '=', id),
                ),
              }
            : {}),
        }),
        build: (found, qc) => {
          const built = inner.build(found, qc)
          const watched = stop !== null && Boolean(found.maybe('stop:watch'))
          return {
            ...built,
            decode: (rows, f) => {
              built.decode(rows, f)
              return { connectionId: id, stop: watched ? stop : null }
            },
          }
        },
      })
    },
    // Runs only once the unit has committed: a delete that failed or drifted leaves every credential and the watch.
    after: async (value) => {
      const { connectionId, stop } = value as Deleted
      if (stop)
        await stopWatch({
          ...stop,
          ...(runtime?.endpoints ? { endpoints: runtime.endpoints } : {}),
          ...(runtime?.fetch ? { fetch: runtime.fetch } : {}),
          ...(runtime?.gmailBaseUrl ? { gmailBaseUrl: runtime.gmailBaseUrl } : {}),
        })
      try {
        await credentials.deleteAll(connectionId)
      } catch {
        console.error('[connections] credentials not deleted after a connection delete')
      }
      return undefined
    },
  }
}
