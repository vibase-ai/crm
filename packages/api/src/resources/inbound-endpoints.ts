import { sql } from 'kysely'
import { z } from 'zod'
import {
  UnitDriftError,
  assertStep,
  codecs,
  defineOperation,
  readMaybe,
  step,
  unit,
  type PreparedOperation,
} from '@vibase/storage'
import { ApiError } from '../errors.js'
import { mintPublicId } from '../forms/public-id.js'
import { eventStatement } from '../outbox.js'
import type { PrepareContext, Registry, TenantOperation } from '../registry.js'
import { afterOf, columnsOf, getOperation, receipt, resultStep, toRecord, updateOperation } from '../storage/crud.js'
import { withColumnFilters } from '../storage/column-filters.js'
import { definePreparedResource, type PreparedEnv } from '../storage/definition.js'
import { canonicalId, prepareCreate, prepareUpdate } from '../storage/prepare.js'
import { withColumnSorts } from '../storage/sorts.js'
import { AUTOMATION_NAME_PATTERN, agents } from './agents.js'
import { parseInput, resourcePath } from './define.js'
import { deleteWithManagedAgent } from './forms.js'

export type InboundEndpointRecord = {
  id: string
  name: string
  public_id: string
  scheme: 'hmac' | 'hmac_timestamped' | 'standard_webhooks' | 'none' | 'integration'
  signature_header: string | null
  signature_encoding: 'hex' | 'base64' | null
  signature_prefix: string | null
  event_id_header: string | null
  event_id_field: string | null
  agent_id: string
  integration: string | null
  previous_public_id: string | null
  previous_public_id_until: string | null
  created_by: string
  created_at: string
  updated_at: string
}

const SCHEMES = ['hmac', 'hmac_timestamped', 'standard_webhooks', 'none', 'integration'] as const
/** [[API1090]] 1090.10: the schemes a create or an update may name in this cycle; `integration` is the connector presets' (D33, [[API1093]]). */
const WRITABLE_SCHEMES = ['hmac', 'hmac_timestamped', 'standard_webhooks', 'none'] as const

const record = z.object({
  id: z
    .uuid()
    .describe("The endpoint's id; also the id of the endpoint's agent, which every receipt is attributed to."),
  name: z
    .string()
    .describe(
      'The endpoint name, unique among live endpoints: a lower-case letter, then lower-case letters, digits and hyphens (at most 40). Never changes.',
    ),
  public_id: z
    .string()
    .describe(
      'The id in the endpoint URL: inb_ and 26 lowercase base32 characters. Minted by Vibase, never changes (a rotated URL gets a new one) and is never reused. For a scheme none endpoint it is the only credential.',
    ),
  scheme: z
    .enum(SCHEMES)
    .describe(
      "How a request is verified: 'hmac' (one header carries the HMAC-SHA256 of the body), 'hmac_timestamped' (a t=,v1= header over the timestamp and body), 'standard_webhooks' (the Standard Webhooks headers), 'none' (no check: the public id is the credential) or 'integration' (a connector's own check).",
    ),
  signature_header: z
    .string()
    .nullable()
    .describe('The header that carries the signature (schemes hmac and hmac_timestamped); null otherwise.'),
  signature_encoding: z
    .enum(['hex', 'base64'], { error: 'signature_encoding must be hex or base64' })
    .nullable()
    .describe('How an hmac signature is encoded: hex or base64; null for the other schemes.'),
  signature_prefix: z
    .string()
    .nullable()
    .describe("Text the hmac header value starts with before the signature (GitHub's 'sha256='), or null."),
  event_id_header: z.string().nullable().describe("The request header that carries the provider's event id, or null."),
  event_id_field: z
    .string()
    .nullable()
    .describe(
      "The top-level or dotted JSON path (at most 3 segments) of the provider's event id in the body, or null.",
    ),
  agent_id: z
    .uuid()
    .describe(
      "The endpoint's agent principal (the same id as the endpoint): keyless, holds no scopes, managed by the endpoint.",
    ),
  integration: z
    .string()
    .nullable()
    .describe('The connector preset the endpoint was made from; null until presets exist.'),
  previous_public_id: z
    .string()
    .nullable()
    .describe(
      'The public id the endpoint had before its last rotation, still accepted until previous_public_id_until; null until rotation exists.',
    ),
  previous_public_id_until: z
    .string()
    .nullable()
    .describe('When previous_public_id stops being accepted; null with it.'),
  created_by: z.uuid().describe('Who created the endpoint.'),
  created_at: z.string(),
  updated_at: z.string(),
})

const nameField = z
  .string()
  .regex(
    AUTOMATION_NAME_PATTERN,
    'name must be a lower-case letter, then lower-case letters, digits and hyphens, at most 40 characters',
  )
  .describe(
    'The endpoint name: a lower-case letter, then lower-case letters, digits and hyphens (at most 40); unique among live endpoints. Never changes.',
  )
/** An HTTP header name as the schemes need it: letters, digits, `-` and `_`. */
const headerName = (field: string) =>
  z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, `${field} must be a header name: 1 to 100 letters, digits, - and _`)
const signaturePrefix = z
  .string()
  .regex(/^[\x20-\x7e]{1,100}$/, 'signature_prefix must be 1 to 100 printable ASCII characters')
/** D9: a top-level or dotted JSON path of at most 3 segments. */
const eventIdPath = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64}){0,2}$/,
    'event_id_field must be a JSON path of 1 to 3 dotted segments of letters, digits, - and _',
  )

const schemeDescription =
  "How a request is verified: 'hmac' (needs signature_header and signature_encoding; signature_prefix optional), 'hmac_timestamped' (needs signature_header; none of the encoding or prefix), 'standard_webhooks' (no signature field) or 'none' (no signature field; the public id in the URL is the only credential)."
// `id`, `public_id`, `name` (on update), `agent_id` and `integration` are not fields: the schemas are strict, so sending one is 400 validation_error.
const create = z.strictObject({
  name: nameField,
  scheme: z
    .enum(WRITABLE_SCHEMES, { error: `scheme must be one of ${WRITABLE_SCHEMES.join(', ')}` })
    .describe(schemeDescription),
  signature_header: headerName('signature_header')
    .nullable()
    .default(null)
    .describe('The header that carries the signature (hmac, hmac_timestamped).'),
  signature_encoding: z
    .enum(['hex', 'base64'], { error: 'signature_encoding must be hex or base64' })
    .nullable()
    .default(null)
    .describe('hex or base64 (hmac only).'),
  signature_prefix: signaturePrefix
    .nullable()
    .default(null)
    .describe("Text before the signature in the header value, such as 'sha256=' (hmac only)."),
  event_id_header: headerName('event_id_header')
    .nullable()
    .default(null)
    .describe("The header that carries the provider's event id; at most one of event_id_header and event_id_field."),
  event_id_field: eventIdPath
    .nullable()
    .default(null)
    .describe(
      "The JSON path of the provider's event id in the body, at most 3 dotted segments; at most one of event_id_header and event_id_field.",
    ),
})
const update = z
  .strictObject({
    scheme: z
      .enum(WRITABLE_SCHEMES, { error: `scheme must be one of ${WRITABLE_SCHEMES.join(', ')}` })
      .describe(schemeDescription),
    signature_header: headerName('signature_header').nullable(),
    signature_encoding: z.enum(['hex', 'base64'], { error: 'signature_encoding must be hex or base64' }).nullable(),
    signature_prefix: signaturePrefix.nullable(),
    event_id_header: headerName('event_id_header').nullable(),
    event_id_field: eventIdPath.nullable(),
  })
  .partial()

type SchemeFields = Pick<
  InboundEndpointRecord,
  'scheme' | 'signature_header' | 'signature_encoding' | 'signature_prefix' | 'event_id_header' | 'event_id_field'
>
/**
 * [[API1090]] 1090.10, from D8 and D9: which fields each scheme requires or forbids, judged on the merged row (an update re-validates the whole row, not only the patch).
 * `hmac` needs a header and an encoding (the prefix is optional); `hmac_timestamped` needs a header and has a fixed encoding and no prefix; `standard_webhooks` and `none` carry no signature field.
 * The event id comes from at most one place. A scheme `integration` row (a connector's check, [[API1093]]) has its own rules and is not judged here.
 */
export function checkEndpoint(m: SchemeFields): void {
  const need = (field: keyof SchemeFields) => {
    if (m[field] === null) throw new ApiError(400, 'validation_error', `${field} is required for scheme ${m.scheme}`)
  }
  const forbid = (field: keyof SchemeFields) => {
    if (m[field] !== null)
      throw new ApiError(400, 'validation_error', `${field} is not used by scheme ${m.scheme}: send null to clear it`)
  }
  if (m.scheme === 'hmac') {
    need('signature_header')
    need('signature_encoding')
  } else if (m.scheme === 'hmac_timestamped') {
    need('signature_header')
    forbid('signature_encoding')
    forbid('signature_prefix')
  } else if (m.scheme === 'standard_webhooks' || m.scheme === 'none') {
    forbid('signature_header')
    forbid('signature_encoding')
    forbid('signature_prefix')
  }
  if (m.event_id_header !== null && m.event_id_field !== null)
    throw new ApiError(400, 'validation_error', 'send at most one of event_id_header and event_id_field')
}

/** The endpoint whose live name this is, for the conflict check and for addressing by name. */
const liveByName = (qc: Parameters<PreparedOperation<unknown>['reads']>[0], name: string) =>
  qc.db
    .selectFrom('inbound_endpoints')
    .select('inbound_endpoints.id')
    .where('inbound_endpoints.name', '=', name)
    .where('inbound_endpoints.deleted_at', 'is', null)

/**
 * Inbound endpoints ([[API1090]], [[API1087]] D3): the addresses a provider's webhook posts to, configuration on `/meta`. Created, changed and deleted by an owner or by an agent the owner granted `inbound_endpoints:write` (the
 * scopes are agent-grantable: under scheme `none` the URL is the credential, D35, so reading it is a grant too). Each endpoint is created with its own credential-less agent principal (D4), an `agents` row sharing the endpoint's id, in the same unit,
 * disabled with it, and managed by it: `agents.update`, `api_keys.create` and `invitations.create` refuse it (`409 endpoint_principal`).
 * `get`, `update` and `delete` name the endpoint by `id` or by `name` in a query selector (1090.8); `registerInboundEndpoints` gives them that wire shape. A live duplicate name is refused in the plan (`409 inbound_endpoint_name_exists`)
 * and again, as a commit-time assertion, in the create's own unit, which a race therefore aborts whole and replans (1090.6). Delete is soft. D1 only: `501 not_implemented` elsewhere.
 */
export const inboundEndpoints = withColumnFilters(
  withColumnSorts(
    definePreparedResource({
      surface: 'meta',
      name: 'inbound_endpoints',
      eventName: 'inbound_endpoint',
      table: 'inbound_endpoints',
      d1Only: true,
      operations: ['list', 'get', 'create', 'update', 'delete'],
      notProposable:
        'opening, changing or closing an address a provider can post to is an owner decision and is not proposable',
      descriptions: {
        list: 'The workspace inbound endpoints: name, public id, verification scheme and its fields, and the event-id location. Filter by name or scheme. Example: vibase inbound-endpoints list --scheme hmac',
        get: 'One inbound endpoint, by id or by name (exactly one of the two). 404 for an unknown or deleted endpoint. Example: vibase inbound-endpoints get --name github',
        create:
          'Create an inbound endpoint and its agent. The public id is minted and returned; name must be unique among live endpoints (409 inbound_endpoint_name_exists). scheme is hmac (signature_header and signature_encoding, optional signature_prefix), hmac_timestamped (signature_header), standard_webhooks or none (no signature field: the public id is the only credential); event_id_header or event_id_field (at most one) says where the provider puts its event id. Example: vibase inbound-endpoints create --name github --scheme hmac --signature-header X-Hub-Signature-256 --signature-encoding hex --signature-prefix sha256= --event-id-header X-GitHub-Delivery',
        update:
          'Change an endpoint, by id or by name (exactly one of the two): its scheme, signature fields and event-id location; never its name or public id. The merged endpoint must still be valid for its scheme (clear a field a new scheme does not use with null). At least one field. Example: vibase inbound-endpoints update --name github --event-id-field data.id',
        delete:
          'Delete an endpoint, by id or by name (exactly one of the two): a soft delete (its public id is never reused, its name may be taken again) that also disables its agent (an agent.updated event before inbound_endpoint.deleted; the agent stays listed and can never be re-enabled). 404 for an unknown or already deleted endpoint. Example: vibase inbound-endpoints delete --name github',
      },
      record,
      create,
      update,
      filters: {},
      override: {
        create: (env, input) => createInboundEndpointOperation(env, input),
        update: (env, input) => {
          const { id, body } = input as { id: string; body: unknown }
          return updateInboundEndpointOperation(env, id, body)
        },
        delete: (env, id) => deleteInboundEndpointOperation(env, id as string),
      },
    }),
    ['name'],
  ),
)

/**
 * `inbound_endpoints.create`: in one unit, first a commit-time assertion that no live endpoint holds the name (a race aborts the whole unit as drift, nothing of it applies, and the operation replans once, so the second plan answers the 409:
 * an `ON CONFLICT` cannot do it across the principal and agent rows, and a caught constraint error would not save the transaction), then the principal, the agents row and its `agent.created`, the endpoint row and `inbound_endpoint.created`, then the result.
 * Shares `agents.create`'s `agent.created` shape, as `forms.create` does. The public id is minted here (D3, by the `frm_` generator); a collision is not retried: the unique index fails the unit.
 */
export function createInboundEndpointOperation(
  env: PreparedEnv,
  input: unknown,
): PreparedOperation<InboundEndpointRecord> {
  const values = prepareCreate(inboundEndpoints, env.actor, input)
  checkEndpoint(values as unknown as SchemeFields)
  const name = values.name as string
  const id = env.newId()
  const agentEventId = env.newId()
  const eventId = env.newId()
  const at = codecs.timestamp.write(env.now)
  const publicId = mintPublicId((n) => env.randomBytes(n), 'inb_')
  return defineOperation<InboundEndpointRecord>({
    name: 'inbound_endpoints.create',
    mutates: true,
    reads: (qc) => ({ conflict: readMaybe(liveByName(qc, name).limit(1)) }),
    build: (found, qc) => {
      const holder = found.maybe('conflict')
      if (holder)
        throw new ApiError(
          409,
          'inbound_endpoint_name_exists',
          `an inbound endpoint named ${name} already exists (${String(holder.id)})`,
        )
      const free = qc.db
        .selectFrom('inbound_endpoints')
        .select(sql<number>`1`.as('one'))
        .where('inbound_endpoints.name', '=', name)
        .where('inbound_endpoints.deleted_at', 'is', null)
      return unit({
        steps: [
          assertStep(qc, sql`not exists ${free}`),
          step(qc.db.insertInto('principals').values({ id, kind: 'agent', created_at: at }), 'first-mutation'),
          step(
            qc.db.insertInto('agents').values({
              id,
              created_at: at,
              updated_at: at,
              name,
              scopes: [],
              disabled_at: null,
              created_by: env.actor.id,
            }),
          ),
          step(
            eventStatement(qc, {
              id: agentEventId,
              at,
              actorId: env.actor.id,
              type: 'agent.created',
              resourceType: 'agent',
              resourceId: id,
              before: null,
              after: { table: 'agents', columns: columnsOf(agents) },
            }),
            'first-event',
          ),
          step(
            qc.db.insertInto('inbound_endpoints').values({
              id,
              created_at: at,
              updated_at: at,
              created_by: env.actor.id,
              name,
              public_id: publicId,
              scheme: values.scheme as SchemeFields['scheme'],
              signature_header: values.signature_header as string | null,
              signature_encoding: values.signature_encoding as 'hex' | 'base64' | null,
              signature_prefix: values.signature_prefix as string | null,
              event_id_header: values.event_id_header as string | null,
              event_id_field: values.event_id_field as string | null,
              agent_id: id,
              integration: null,
              previous_public_id: null,
              previous_public_id_until: null,
            }),
          ),
          step(
            eventStatement(qc, {
              id: eventId,
              at,
              actorId: env.actor.id,
              type: 'inbound_endpoint.created',
              resourceType: 'inbound_endpoint',
              resourceId: id,
              before: null,
              after: afterOf(inboundEndpoints),
            }),
          ),
          resultStep(inboundEndpoints, qc, env, id, eventId),
        ],
        events: [receipt(agents, agentEventId, 'created', id), receipt(inboundEndpoints, eventId, 'created', id)],
        decode: (rows) => {
          if (rows.length === 0) throw new UnitDriftError('inbound_endpoints.create')
          return toRecord(inboundEndpoints, rows[0]!) as InboundEndpointRecord
        },
      })
    },
  })
}

/** `inbound_endpoints.update`: the generic update (a stamp-guarded UPDATE and `inbound_endpoint.updated`), refusing an empty body, with the merged row re-validated by scheme against the stored one. The agent is left alone: the name never changes. */
export function updateInboundEndpointOperation(
  env: PreparedEnv,
  rawId: string,
  body: unknown,
): PreparedOperation<InboundEndpointRecord> {
  const values = prepareUpdate(inboundEndpoints, env.actor, body)
  if (Object.keys(values).length === 0) throw new ApiError(400, 'validation_error', 'send at least one field to change')
  return updateOperation(inboundEndpoints, env, rawId, body, (before) => {
    checkEndpoint({ ...before, ...values } as SchemeFields)
    return {}
  }) as PreparedOperation<InboundEndpointRecord>
}

/** `inbound_endpoints.delete` (D4): the soft delete, and the endpoint's agent is disabled in the same unit with its `agent.updated` before `inbound_endpoint.deleted`; an agent already disabled is left alone and emits nothing. */
export function deleteInboundEndpointOperation(env: PreparedEnv, rawId: string): PreparedOperation<void> {
  return deleteWithManagedAgent(inboundEndpoints, env, rawId)
}

// ---- addressing by id or by name (1090.8) ---------------------------------------------------------------------------

/** The selector of `get`, `update` and `delete`: exactly one of the endpoint's `id` and its `name`, in the query, so no value is read both ways (a name may look like a UUID). */
const selector = z.object({
  id: z.uuid().optional().describe("The endpoint's id; send exactly one of id and name."),
  name: nameField.optional().describe("The endpoint's name; send exactly one of id and name."),
})

/** The id of the live endpoint of that name, or null: what a name-addressed call resolves in `prepare`, by a read-only unit, before its own unit is built on the id. */
function resolveName(name: string): PreparedOperation<string | null> {
  return defineOperation({
    name: 'inbound_endpoints.resolve_name',
    mutates: false,
    reads: (qc) => ({ row: readMaybe(liveByName(qc, name).limit(1)) }),
    build: (found) =>
      unit({ steps: [], events: [], decode: () => (found.maybe('row')?.id as string | undefined) ?? null }),
  })
}

/** The id the call names: `400 validation_error` for both or neither, the id as sent, or the name's live endpoint (`404 not_found` for an unknown or deleted name). */
async function targetOf(query: unknown, ctx: PrepareContext | undefined): Promise<string> {
  const { id, name } = parseInput(selector, query) as { id?: string; name?: string }
  if ((id === undefined) === (name === undefined))
    throw new ApiError(400, 'validation_error', 'send exactly one of id and name')
  if (id !== undefined) return canonicalId(inboundEndpoints, id)
  if (!ctx) throw new Error('inbound_endpoints: a name needs the plan context')
  const found = await ctx.read(resolveName(name!))
  if (found === null) throw new ApiError(404, 'not_found', 'inbound_endpoint not found')
  return found
}

/**
 * Registers the resource and gives it its wire shape: `create` replans once when a racing create took the name, and `get`, `update` and `delete` take the selector (`?id=` or `?name=`) on `…/inbound-endpoints/one`
 * in place of the generic `{id}` path (1090.8: one shape on REST, MCP and the CLI, all derived from the registry). The suites that build their own registry call this too.
 */
export function registerInboundEndpoints(registry: Registry): Registry {
  registry.registerResource(inboundEndpoints)
  const path = `${resourcePath(inboundEndpoints)}/one`
  const addressed = (op: TenantOperation, prepare: TenantOperation['prepare']): TenantOperation => ({
    ...op,
    path,
    prepare,
  })
  registry.decorate('inbound_endpoints.create', (op) => ({ ...op, replanOnDrift: true }))
  registry.reshape('inbound_endpoints.get', (op) => ({
    ...addressed(op, async (env, input, ctx) => getOperation(inboundEndpoints, env, await targetOf(input.query, ctx))),
    request: { query: selector },
  }))
  registry.reshape('inbound_endpoints.update', (op) => ({
    ...addressed(op, async (env, input, ctx) => {
      parseInput(selector, input.query)
      prepareUpdate(inboundEndpoints, env.actor, input.body) // a bad body is 400 before a name is looked up
      return updateInboundEndpointOperation(env, await targetOf(input.query, ctx), input.body)
    }),
    request: { query: selector, body: update },
  }))
  registry.reshape('inbound_endpoints.delete', (op) => ({
    ...addressed(op, async (env, input, ctx) => deleteInboundEndpointOperation(env, await targetOf(input.query, ctx))),
    request: { query: selector },
  }))
  return registry
}
