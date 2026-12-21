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
import { openToken } from '../connections/credentials.js'
import type { InboundSecretsPort } from '../inbound/port.js'
import { integrationUnknown, installedPresets, presetColumns, type InboundPreset } from '../inbound/presets.js'
import type { InstalledConnector } from '../connections/installed.js'
import { INBOUND_OVERLAP_MS, secretFits, secretFormat, storeSecret, generateSecret } from '../inbound/secrets.js'
import type { WebhooksRuntime } from '../webhooks/config.js'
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
  secret_set_at?: string | null
  url?: string | null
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
    .describe(
      'The integration (a connector preset) the endpoint was made from, by name; null for a hand-written endpoint. An endpoint made from a data preset keeps verifying if its connector is removed; one made from a callback preset answers 503 integration_unavailable then.',
    ),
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
  secret_set_at: z
    .string()
    .nullable()
    .optional()
    .describe(
      "When the endpoint's signing secret was last written (generated, rotated or set), or null when it has none (scheme none, or a signed endpoint whose secret was not stored: rotate_secret makes it whole). The secret itself is never part of the record.",
    ),
  url: z
    .string()
    .nullable()
    .optional()
    .describe(
      "The address a provider posts to: this instance's public base URL, /in/ and the public_id. Derived, never stored. Null when the instance has no public base URL (PUBLIC_BASE_URL) set. For a scheme none endpoint it is the only credential.",
    ),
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
/** An integration's name: the same pattern as an automation's (D33). */
const integrationField = z
  .string()
  .regex(
    AUTOMATION_NAME_PATTERN,
    'integration must be a lower-case letter, then lower-case letters, digits and hyphens, at most 40 characters',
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
    .optional()
    .describe(`${schemeDescription} Required unless you give integration.`),
  integration: integrationField
    .optional()
    .describe(
      "A connector's integration by name (schema_get lists them, with each connector): the server expands its verify scheme and event id into the endpoint, so you give no scheme or signature field. An unknown name is 400 integration_unknown. Not with scheme, signature_* or event_id_*.",
    ),
  signed: z
    .boolean()
    .optional()
    .describe(
      'With integration only: false creates the endpoint unsigned (scheme none, the public id is the only credential) where the integration allows it (the provider may send no signature); default true.',
    ),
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
    integration: integrationField.describe(
      "Move the endpoint onto a connector's integration by name: its verify scheme and event id replace the endpoint's scheme fields. An unknown name is 400 integration_unknown. Not with scheme, signature_* or event_id_*; changing any of those instead makes the endpoint hand-written (integration null).",
    ),
    signed: z
      .boolean()
      .describe(
        'With integration only: false makes the endpoint unsigned (scheme none) where the integration allows it.',
      ),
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
 * The event id comes from at most one place. A scheme `integration` row (a connector's check, [[API1093]]) carries no signature field.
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
  } else if (m.scheme === 'standard_webhooks' || m.scheme === 'none' || m.scheme === 'integration') {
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
      // [[API1095]] 1095.6: read through the secret port after the unit (the `after` stage `registerInboundEndpoints` gives each operation); the column the record is read with is a null, never stored and never in an event.
      // [[API1091]] 1091.4: `url` is the same kind of field, filled by the same stage from the instance's public base URL (`registerInboundEndpoints`); a registry built with no runtime answers null.
      derived: {
        secret_set_at: { kind: 'timestamp', expression: () => sql`null` },
        url: { kind: 'text', expression: () => sql`null` },
      },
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

/** The generic fields an `integration` may not be combined with: given non-null, they are the endpoint's own scheme (D33). */
const GENERIC_FIELDS = [
  'scheme',
  'signature_header',
  'signature_encoding',
  'signature_prefix',
  'event_id_header',
  'event_id_field',
] as const

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** What an `integration` call is: the name and the `signed` choice, from the raw body, with the 400s of a mix of integration, signed and generic fields. */
function integrationOf(
  raw: unknown,
  allowNullGeneric: boolean,
): { integration: string; signed: boolean | undefined } | null {
  const given = isObject(raw) ? raw : {}
  const integration = given.integration
  const signed = given.signed
  if (integration === undefined) {
    if (signed !== undefined) throw new ApiError(400, 'validation_error', 'signed needs integration')
    return null
  }
  const clash = GENERIC_FIELDS.filter((f) => given[f] !== undefined && (!allowNullGeneric || given[f] !== null))
  if (clash.length > 0)
    throw new ApiError(
      400,
      'validation_error',
      `send integration or the scheme fields, not both (${clash.join(', ')} given with integration ${String(integration)})`,
    )
  return { integration: String(integration), signed: signed as boolean | undefined }
}

/** The preset a name resolves to, or `400 integration_unknown`. */
function presetNamed(presets: ReadonlyMap<string, InboundPreset>, name: string): InboundPreset {
  const preset = presets.get(name)
  if (!preset) throw integrationUnknown(name)
  return preset
}

/** What a create writes: the scheme fields (from the body, or expanded from the integration's preset) and the integration's name. */
function planCreate(
  env: PreparedEnv,
  input: unknown,
  presets: ReadonlyMap<string, InboundPreset>,
): { values: Record<string, unknown>; integration: string | null } {
  const asked = integrationOf(input, true)
  if (asked === null) {
    const values = prepareCreate(inboundEndpoints, env.actor, input)
    if (values.scheme === undefined)
      throw new ApiError(400, 'validation_error', 'scheme is required (or give integration)')
    checkEndpoint(values as unknown as SchemeFields)
    return { values, integration: null }
  }
  const parsed = parseInput(create, input) as { name: string }
  const columns = presetColumns(presetNamed(presets, asked.integration), asked.signed)
  return { values: { name: parsed.name, ...columns }, integration: asked.integration }
}

/**
 * `inbound_endpoints.create`: in one unit, first a commit-time assertion that no live endpoint holds the name (a race aborts the whole unit as drift, nothing of it applies, and the operation replans once, so the second plan answers the 409:
 * an `ON CONFLICT` cannot do it across the principal and agent rows, and a caught constraint error would not save the transaction), then the principal, the agents row and its `agent.created`, the endpoint row and `inbound_endpoint.created`, then the result.
 * Shares `agents.create`'s `agent.created` shape, as `forms.create` does. The public id is minted here (D3, by the `frm_` generator); a collision is not retried: the unique index fails the unit.
 */
export function createInboundEndpointOperation(
  env: PreparedEnv,
  input: unknown,
  presets: ReadonlyMap<string, InboundPreset> = new Map(),
): PreparedOperation<InboundEndpointRecord> {
  const { values, integration } = planCreate(env, input, presets)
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
              integration,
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

/**
 * `inbound_endpoints.update`: the generic update (a stamp-guarded UPDATE and `inbound_endpoint.updated`), refusing an empty body, with the merged row re-validated by scheme against the stored one. The agent is left alone: the name never changes.
 * [[API1093]] 1093.3 (D33): `integration` replaces every scheme field with the preset's and stores its name; generic scheme or event-id fields clear the integration (the endpoint becomes hand-written); the two in one body are `400`.
 */
export function updateInboundEndpointOperation(
  env: PreparedEnv,
  rawId: string,
  body: unknown,
  /** Told the stored row the update is judged against (the scheme it had), for the secret the update may need ([[API1095]] 1095.4). */
  seen?: (before: InboundEndpointRecord) => void,
  presets: ReadonlyMap<string, InboundPreset> = new Map(),
): PreparedOperation<InboundEndpointRecord> {
  const asked = integrationOf(body, false)
  if (asked !== null) {
    const columns = presetColumns(presetNamed(presets, asked.integration), asked.signed)
    return updateOperation(inboundEndpoints, env, rawId, {}, (before) => {
      seen?.(before as unknown as InboundEndpointRecord)
      return { ...columns, integration: asked.integration }
    }) as PreparedOperation<InboundEndpointRecord>
  }
  const values = prepareUpdate(inboundEndpoints, env.actor, body)
  if (Object.keys(values).length === 0) throw new ApiError(400, 'validation_error', 'send at least one field to change')
  return updateOperation(inboundEndpoints, env, rawId, body, (before) => {
    const merged = { ...before, ...values } as SchemeFields
    checkEndpoint(merged)
    // 1093.19: a generic update that leaves scheme `integration` would clear the integration and leave a row no delivery can pass.
    if (merged.scheme === 'integration')
      throw new ApiError(
        400,
        'validation_error',
        'this endpoint verifies by its integration: send scheme to make it hand-written (with its fields), or integration to change its preset',
      )
    seen?.(before as unknown as InboundEndpointRecord)
    // Any scheme or event-id field written by hand makes the endpoint hand-written (1093.3).
    return { integration: null }
  }) as PreparedOperation<InboundEndpointRecord>
}

/** The scheme an update or create body will leave the endpoint with, when the body says (an `integration`, or a `scheme`): what the secret stage needs to know before any write. */
function schemeAfter(body: unknown, presets: ReadonlyMap<string, InboundPreset>): string | undefined {
  const asked = integrationOf(body, false)
  if (asked !== null) return presetColumns(presetNamed(presets, asked.integration), asked.signed).scheme
  const scheme = isObject(body) ? body.scheme : undefined
  return typeof scheme === 'string' ? scheme : undefined
}

/**
 * `inbound_endpoints.rotate_url` ([[API1095]] D35, 1095.9): a new `public_id`; the current one becomes `previous_public_id` and stays accepted until `previous_public_id_until`, 24 hours on. A second rotation replaces the previous one, so at most one old URL lives.
 * The generic update on the id (a stamp-guarded UPDATE, so a concurrent change applies nothing and answers `409 conflict`, and `inbound_endpoint.updated` with both images), the new values taken from the row it read.
 */
export function rotateUrlOperation(env: PreparedEnv, rawId: string): PreparedOperation<InboundEndpointRecord> {
  const publicId = mintPublicId((n) => env.randomBytes(n), 'inb_')
  const until = codecs.timestamp.write(new Date(env.now.getTime() + INBOUND_OVERLAP_MS))
  return updateOperation(inboundEndpoints, env, rawId, {}, (before) => ({
    public_id: publicId,
    previous_public_id: (before as unknown as InboundEndpointRecord).public_id,
    previous_public_id_until: until,
  })) as PreparedOperation<InboundEndpointRecord>
}

/** `inbound_endpoints.delete` (D4): the soft delete, and the endpoint's agent is disabled in the same unit with its `agent.updated` before `inbound_endpoint.deleted`; an agent already disabled is left alone and emits nothing. */
export function deleteInboundEndpointOperation(env: PreparedEnv, rawId: string): PreparedOperation<void> {
  return deleteWithManagedAgent(inboundEndpoints, env, rawId)
}

// ---- addressing by id or by name (1090.8) ---------------------------------------------------------------------------

/** The selector of `get`, `update` and `delete`: exactly one of the endpoint's `id` and its `name`, in the query, so no value is read both ways (a name may look like a UUID). */
export const endpointSelector = z.object({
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
  const { id, name } = parseInput(endpointSelector, query) as { id?: string; name?: string }
  if ((id === undefined) === (name === undefined))
    throw new ApiError(400, 'validation_error', 'send exactly one of id and name')
  if (id !== undefined) return canonicalId(inboundEndpoints, id)
  if (!ctx) throw new Error('inbound_endpoints: a name needs the plan context')
  const found = await ctx.read(resolveName(name!))
  if (found === null) throw new ApiError(404, 'not_found', 'inbound_endpoint not found')
  return found
}

/** What a secret operation needs to know of an endpoint: its id, name and scheme. */
export type EndpointFacts = { id: string; name: string; scheme: InboundEndpointRecord['scheme'] }

/** The facts of the live endpoint a selector names (`id` or `name`), or null for an unknown or deleted one: the read a control operation's `env.read` runs (the endpoint lives in the CRM database). */
export function endpointFactsOperation(by: { id: string } | { name: string }): PreparedOperation<EndpointFacts | null> {
  return defineOperation<EndpointFacts | null>({
    name: 'inbound_endpoints.facts',
    mutates: false,
    reads: (qc) => ({
      row: readMaybe(
        qc.db
          .selectFrom('inbound_endpoints')
          .select(['inbound_endpoints.id', 'inbound_endpoints.name', 'inbound_endpoints.scheme'])
          .where('inbound_endpoints.deleted_at', 'is', null)
          .where(
            'id' in by ? 'inbound_endpoints.id' : 'inbound_endpoints.name',
            '=',
            'id' in by ? canonicalId(inboundEndpoints, by.id) : by.name,
          )
          .limit(1),
      ),
    }),
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () => {
          const row = found.maybe('row')
          return row ? ({ id: row.id, name: row.name, scheme: row.scheme } as EndpointFacts) : null
        },
      }),
  })
}

/** What the secret stage of a write remembers of the call that made its value: the call's environment and, for an update, the scheme the row had. */
type Remembered = { env: PreparedEnv; oldScheme?: InboundEndpointRecord['scheme'] }

/** A copy of `inner` whose decoded value is remembered with `what`, for the `after` stage (which is handed the value only). */
function remember(
  inner: PreparedOperation<unknown>,
  what: () => Remembered,
  into: WeakMap<object, Remembered>,
): PreparedOperation<unknown> {
  return {
    ...inner,
    build: (found, qc) => {
      const built = inner.build(found, qc)
      return {
        ...built,
        decode: (rows, f) => {
          const value = built.decode(rows, f)
          if (typeof value === 'object' && value !== null) into.set(value, what())
          return value
        },
      }
    },
  }
}

const failure = (err: unknown) => (err instanceof Error ? err.name : 'error')

/**
 * Registers the resource and gives it its wire shape: `create` replans once when a racing create took the name, and `get`, `update` and `delete` take the selector (`?id=` or `?name=`) on `…/inbound-endpoints/one`
 * in place of the generic `{id}` path (1090.8: one shape on REST, MCP and the CLI, all derived from the registry). The suites that build their own registry call this too.
 *
 * With a `runtime` ([[API1095]], the registry of every deployment passes one, possibly with no store or key) the writes and reads also reach the secrets: a signed `create` is refused `501` before any write when the deployment has no store
 * or no `CREDENTIALS_KEY`, and once its unit has committed it stores a generated secret (a failure is logged by endpoint name and the create still answers `201` with `secret_set_at` null); an `update` stores one when the scheme calls for it (1095.4);
 * `get`, `list`, `create` and `update` answer `secret_set_at` from the store, one read per page; `rotate_url` joins. Without a `runtime` the endpoints are the plain resource and `secret_set_at` is null.
 */
export function registerInboundEndpoints(
  registry: Registry,
  runtime?: WebhooksRuntime | null,
  /** [[API1093]] D33: the installed connectors, whose presets `integration` resolves through. Read on each call, so a list that changes is never stale. */
  connectors: readonly InstalledConnector[] = [],
): Registry {
  registry.registerResource(inboundEndpoints)
  const path = `${resourcePath(inboundEndpoints)}/one`
  const addressed = (op: TenantOperation, prepare: TenantOperation['prepare']): TenantOperation => ({
    ...op,
    path,
    prepare,
  })
  const presetsNow = () => installedPresets(connectors)
  const port: InboundSecretsPort | null = runtime?.inboundSecrets ?? null
  const key = runtime?.key ?? null
  const remembered = new WeakMap<object, Remembered>()
  /** `501` for a deployment that cannot hold a secret; the codes are the webhooks' own. */
  const requireStore = () => {
    if (!port)
      throw new ApiError(
        501,
        'provider_not_configured',
        'inbound endpoint secrets are held in the control plane; this deployment has none',
      )
    if (!key)
      throw new ApiError(
        501,
        'webhooks_not_configured',
        'signed inbound endpoints need a credentials key: set CREDENTIALS_KEY (base64 of 32 bytes)',
      )
    return { port, key }
  }
  /** `secret_set_at` of one record (a read: a store failure is the caller's error). */
  const withSetAt = async (value: unknown): Promise<unknown> => {
    if (!port) return value
    const rec = value as InboundEndpointRecord
    const at = (await port.setAt({ endpointIds: [rec.id] }))[rec.id] ?? null
    return { ...rec, secret_set_at: at }
  }
  const afterOf1 = (op: TenantOperation): TenantOperation => (port ? { ...op, after: withSetAt } : op)
  const writeOf = (env: Remembered['env']) => ({
    actorId: env.actor.id,
    now: env.now,
    newId: () => env.newId(),
    randomBytes: (n: number) => env.randomBytes(n),
  })

  registry.decorate('inbound_endpoints.create', (op) => {
    const base = { ...op, replanOnDrift: true }
    if (runtime === undefined) return base
    return {
      ...base,
      prepare: async (env, input) => {
        const presets = presetsNow()
        const inner = createInboundEndpointOperation(env, input.body, presets) as PreparedOperation<unknown>
        const scheme = schemeAfter(input.body, presets)
        if (typeof scheme === 'string' && secretFormat(scheme) !== null) requireStore()
        return remember(inner, () => ({ env }), remembered)
      },
      after: async (value) => {
        const rec = value as InboundEndpointRecord
        const what = remembered.get(rec)
        const format = secretFormat(rec.scheme)
        if (!port || !key || !what || format === null) return { ...rec, secret_set_at: null }
        try {
          const at = await storeSecret(
            port,
            key,
            writeOf(what.env),
            rec.id,
            generateSecret(format, (n) => what.env.randomBytes(n)),
            'inbound_endpoint.secret_generated',
          )
          return { ...rec, secret_set_at: at }
        } catch (err) {
          console.error(`[inbound] the secret of endpoint ${rec.name} was not stored: error=${failure(err)}`)
          return { ...rec, secret_set_at: null }
        }
      },
    }
  })
  registry.decorate('inbound_endpoints.list', (op) =>
    port
      ? {
          ...op,
          after: async (value) => {
            const page = value as { data: InboundEndpointRecord[] }
            const at = await port.setAt({ endpointIds: page.data.map((r) => r.id) })
            return { ...page, data: page.data.map((r) => ({ ...r, secret_set_at: at[r.id] ?? null })) }
          },
        }
      : op,
  )
  registry.reshape('inbound_endpoints.get', (op) =>
    afterOf1({
      ...addressed(op, async (env, input, ctx) =>
        getOperation(inboundEndpoints, env, await targetOf(input.query, ctx)),
      ),
      request: { query: endpointSelector },
    }),
  )
  registry.reshape('inbound_endpoints.update', (op) => {
    const addressedUpdate: TenantOperation = {
      ...addressed(op, async (env, input, ctx) => {
        parseInput(endpointSelector, input.query)
        const presets = presetsNow()
        // a bad body is 400 before a name is looked up: an integration body is judged by its own rules, any other by the schema
        if (integrationOf(input.body, false) === null) prepareUpdate(inboundEndpoints, env.actor, input.body)
        else parseInput(update, input.body)
        // [[API1095]] 1095.31: a body that sets a signed scheme (or an integration that is signed) needs a store and a key, as a signed create does: refused before any write.
        const newScheme = schemeAfter(input.body, presets)
        if (runtime !== undefined && typeof newScheme === 'string' && secretFormat(newScheme) !== null) requireStore()
        let oldScheme: InboundEndpointRecord['scheme'] | undefined
        const inner = updateInboundEndpointOperation(
          env,
          await targetOf(input.query, ctx),
          input.body,
          (before) => {
            oldScheme = before.scheme
          },
          presets,
        )
        return runtime === undefined
          ? inner
          : remember(
              inner as PreparedOperation<unknown>,
              () => ({ env, ...(oldScheme ? { oldScheme } : {}) }),
              remembered,
            )
      }),
      request: { query: endpointSelector, body: update },
    }
    if (runtime === undefined) return addressedUpdate
    return {
      ...addressedUpdate,
      after: async (value) => {
        const rec = value as InboundEndpointRecord
        const what = remembered.get(rec)
        if (!port) return rec
        try {
          const format = secretFormat(rec.scheme)
          if (key && what && format !== null) {
            const newest = await port.newest({ endpointId: rec.id })
            const crossing =
              what.oldScheme !== undefined &&
              what.oldScheme !== 'none' &&
              (what.oldScheme === 'standard_webhooks') !== (format === 'standard_webhooks')
            let generate = newest === null || crossing
            if (!generate && newest) {
              try {
                generate = !secretFits(format, await openToken(key.bytes, newest.sealed))
              } catch {
                generate = true
              }
            }
            if (generate)
              await storeSecret(
                port,
                key,
                writeOf(what.env),
                rec.id,
                generateSecret(format, (n) => what.env.randomBytes(n)),
                'inbound_endpoint.secret_generated',
              )
          }
          return await withSetAt(rec)
        } catch (err) {
          console.error(`[inbound] the secret of endpoint ${rec.name} was not stored: error=${failure(err)}`)
          return { ...rec, secret_set_at: null }
        }
      },
    }
  })
  registry.reshape('inbound_endpoints.delete', (op) => ({
    ...addressed(op, async (env, input, ctx) => deleteInboundEndpointOperation(env, await targetOf(input.query, ctx))),
    request: { query: endpointSelector },
  }))
  registry.register(
    afterOf1({
      kind: 'tenant',
      surface: 'meta',
      validation: 'handler',
      tags: [inboundEndpoints.name],
      d1Only: true,
      name: 'inbound_endpoints.rotate_url',
      summary: "Rotate an inbound endpoint's URL",
      description:
        'Gives the endpoint a new public id, so a new URL, and keeps the old URL working for 24 hours (previous_public_id and previous_public_id_until) so the provider can be switched without dropping deliveries. Works for every scheme: for a scheme none endpoint the URL is the only credential, so this is how it is rotated. A second rotation within the 24 hours replaces the previous URL: the older one stops at once. By id or by name (exactly one of the two). Emits inbound_endpoint.updated. Example: vibase inbound-endpoints rotate-url --name github',
      method: 'post',
      path: `${path}/rotate-url`,
      scope: { resource: 'inbound_endpoints', action: 'write' },
      proposal: {
        eligible: false,
        reason: 'changing the address a provider posts to is an owner decision and is not proposable',
      },
      request: { query: endpointSelector },
      response: { status: 200, schema: inboundEndpoints.record },
      prepare: async (env, input, ctx) => rotateUrlOperation(env, await targetOf(input.query, ctx)),
    }),
  )
  // [[API1091]] D3, 1091.4: the endpoint's `url` on every answer (get, list, create, update, rotate_url), from the public base URL the runtime carries: the base, `/in/` and the record's `public_id`. Added last, so it
  // follows each operation's own `after` (the secret stage), and the url of an answer that names a rotated id is the NEW one. No base: the field stays the null the read gave it.
  const base = runtime?.publicBaseUrl?.replace(/\/+$/, '') ?? null
  if (base !== null) {
    const withUrl = (rec: InboundEndpointRecord): InboundEndpointRecord => ({
      ...rec,
      url: `${base}/in/${rec.public_id}`,
    })
    for (const name of [
      'inbound_endpoints.get',
      'inbound_endpoints.list',
      'inbound_endpoints.create',
      'inbound_endpoints.update',
      'inbound_endpoints.rotate_url',
    ])
      registry.decorate(name, (op) => ({
        ...op,
        after: async (value, ctx) => {
          const answer = op.after ? await op.after(value, ctx) : value
          const page = answer as { data?: InboundEndpointRecord[] }
          return Array.isArray(page.data)
            ? { ...page, data: page.data.map(withUrl) }
            : withUrl(answer as InboundEndpointRecord)
        },
      }))
  }
  return registry
}
