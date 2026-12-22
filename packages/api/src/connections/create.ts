// `connections.create` ([[CHN1069]] D12, 1066.23; D10's connect half, 1069.4-1069.7): a person connects an address to an installed connector. Core calls the connector's `connect`
// and parses its answer at runtime, then runs ONE unit as the person: the own `email` identity for the address, the connection (its connector and capabilities), the provider's
// row in `connection_providers` and `connection.created`. The unit's guards are commit-time assertions (`NOT EXISTS`, invariant 3), so a writer between the plan and the commit
// aborts it as drift and the second plan reads the winner and refuses with its code.
import { z } from 'zod'
import type { ConnectorHostApi } from '../connectors/host.js'
import { normalizeIdentityValue } from '../identity/normalize.js'
import { ApiError } from '../errors.js'
import type { TenantOperation } from '../registry.js'
import { connections, type ConnectionRecord } from '../resources/connections.js'
import { CONNECTOR_CAPABILITIES } from '../vocabularies.js'
import { connectorUnit } from './connector-unit.js'
import { addressKindOf, type InstalledConnector } from './installed.js'

const body = z.strictObject({
  connector: z
    .string()
    .min(1)
    .max(64)
    .describe("The installed connector's id, as `schema.get` lists it under connectors."),
  address: z.string().min(1).describe("The address to connect: the connection's own identity."),
  capabilities: z
    .array(z.enum(CONNECTOR_CAPABILITIES))
    .min(1)
    .optional()
    .describe(
      'What the connection should do: a non-empty subset of what the connector offers. Default: everything it offers.',
    ),
})

/** The code a connector may refuse with (1069.4): lower snake case, 1 to 64 characters. */
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/
const MAX_ACCOUNT_ID = 200

const failed = (): ApiError =>
  new ApiError(502, 'connector_failed', 'the connector did not answer the connect with an account')

interface Connected {
  account_id: string
  capabilities: string[]
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Calls the connector's `connect` and parses its answer (1069.4, 1069.5): `{ account_id, display_name?, capabilities }` with a non-empty subset of what was asked, or
 * `{ refused: { code, message } }` (422 with that code). A throw, a credential and anything else are `502 connector_failed`, and nothing has been written.
 */
async function connectAnswer(
  installed: InstalledConnector,
  address: string,
  requested: readonly string[],
  host: ConnectorHostApi | undefined,
): Promise<Connected> {
  let raw: unknown
  try {
    // [[CHN1124]] D7: the host bound to this connector, as `send` gets it.
    raw = await (installed.connect as (input: unknown, host?: unknown) => unknown)(
      { address, capabilities: [...requested] },
      host,
    )
  } catch (err) {
    // The class only: a connector's message may carry a provider's text or a secret.
    console.error(`[connector] ${installed.id}: connect failed (${err instanceof Error ? err.name : 'error'})`)
    throw failed()
  }
  if (!isObject(raw)) throw failed()
  if (Object.hasOwn(raw, 'refused')) {
    const refused = raw.refused
    if (
      Object.keys(raw).length !== 1 ||
      !isObject(refused) ||
      typeof refused.code !== 'string' ||
      !REFUSAL_CODE.test(refused.code) ||
      typeof refused.message !== 'string' ||
      refused.message.length === 0
    )
      throw failed()
    throw new ApiError(422, refused.code, refused.message)
  }
  // 1069.5: until the first connector with a credential wires the credential store, a credential is refused before any write.
  if (Object.hasOwn(raw, 'credential')) throw failed()
  const { account_id, display_name, capabilities } = raw
  if (typeof account_id !== 'string' || account_id.length === 0 || account_id.length > MAX_ACCOUNT_ID) throw failed()
  if (display_name !== undefined && typeof display_name !== 'string') throw failed()
  if (
    !Array.isArray(capabilities) ||
    capabilities.length === 0 ||
    !capabilities.every((c) => typeof c === 'string' && requested.includes(c))
  )
    throw failed()
  return { account_id, capabilities: [...new Set(capabilities as string[])] }
}

/** [[CHN1124]] D8: a committed connection the connector is still to be told about, carried from the unit's decode to the `after` stage. */
const TOLD = Symbol('connected connection to tell')
interface Told {
  readonly [TOLD]: true
  inner: ConnectionRecord
  connector: InstalledConnector
  connected: { id: string; account_id: string; address: string; capabilities: string[] }
}
const isTold = (v: unknown): v is Told => typeof v === 'object' && v !== null && TOLD in v

export function connectionCreateOperation(
  connectors: readonly InstalledConnector[],
  hostFor?: (connector: InstalledConnector) => ConnectorHostApi,
): TenantOperation {
  return {
    kind: 'tenant',
    surface: 'meta',
    name: 'connections.create',
    summary: 'Connect an address to an installed connector',
    description:
      "Human only. Names an installed connector and an address (an email address, or a phone number for a messaging connector: schema.get lists each connector's address_kind); Vibase asks the connector to connect it and records the connection, its own address (an own identity of that kind), what the connection can do (capabilities: capture, send, and so on; default everything the connector offers) and the connector. Answers 201 with the connection. 404 connector_not_installed (checked before the address); 400 validation_error for an address that is not valid for the connector's kind; 422 capability_not_offered for a capability the connector does not offer, or with the connector's own code when it refuses the address; 409 already_connected for an account that is connected; 409 capture_owned when another live connection on the address already captures (connect again without capture, or disconnect it first); 409 purge_in_progress while a purge of the account has not finished; 502 connector_failed when the connector gave no valid answer. 403 user_required for an agent.",
    tags: ['connections'],
    method: 'post',
    path: '/connections',
    scope: { resource: 'connections', action: 'write' },
    proposal: { eligible: false, reason: "connecting an account is a person's act and is not proposable" },
    validation: 'adapter',
    d1Only: true,
    // A unit that drifted (the address became captured, the account was connected, an identity appeared) is planned afresh: the second plan reads the winner and refuses with its code.
    replanOnDrift: true,
    request: { body },
    response: { status: 201, schema: connections.record },
    // [[CHN1124]] D8: the connector is told once the unit has committed, and before the 201 (as `disconnected` is in `connections.delete`); a throw is logged by its class and never undoes the connection.
    after: async (value) => {
      if (!isTold(value)) return value
      try {
        await (value.connector.connected as (c: unknown, h?: unknown) => unknown)(
          value.connected,
          hostFor?.(value.connector),
        )
      } catch (err) {
        console.error(
          `[connector] ${value.connector.id}: connected failed (${err instanceof Error ? err.name : 'error'})`,
        )
      }
      return value.inner
    },
    prepare: async (env, input) => {
      // Refusal order: the scope and `d1Only` first (before `prepare`); then who (before the connector is called), the connector, the address, its capabilities, then its answer.
      if (env.actor.kind !== 'user')
        throw new ApiError(403, 'user_required', 'connecting an account needs a signed-in person')
      const asked = input.body as z.infer<typeof body>
      // [[CHN213]] D5 (213.24): the connector first, because the kind of address is the connector's; an unknown connector answers 404 whatever the address.
      const installed = connectors.find((c) => c.id === asked.connector)
      if (!installed)
        throw new ApiError(404, 'connector_not_installed', `no connector "${asked.connector}" is installed`)
      // [[CHN211]] D4: a connector that connects through the browser is connected with `connections.authorize`, whatever the address.
      if (typeof installed.authorize === 'function')
        throw new ApiError(
          422,
          'authorize_required',
          `connector "${installed.id}" connects through the person's browser: use connections.authorize with this connector`,
        )
      const kind = addressKindOf(installed)
      let address: string
      try {
        address = normalizeIdentityValue(kind, asked.address)
      } catch {
        throw new ApiError(
          400,
          'validation_error',
          `address is not a valid ${kind === 'phone' ? 'phone number' : 'email address'}`,
        )
      }
      // [[API1093]] D33: a connector that only contributes inbound presets has no connection to make.
      if (typeof installed.connect !== 'function' || installed.capabilities === undefined)
        throw new ApiError(
          400,
          'connector_not_connectable',
          `connector "${installed.id}" only contributes inbound integrations: it has no connection to create`,
        )
      const offered = installed.capabilities
      const requested = [...new Set(asked.capabilities ?? offered)]
      const missing = requested.filter((c) => !offered.includes(c))
      if (missing.length > 0)
        throw new ApiError(
          422,
          'capability_not_offered',
          `connector "${installed.id}" does not offer ${missing.join(', ')} (it offers ${offered.join(', ')})`,
        )
      const answer = await connectAnswer(installed, address, requested, hostFor?.(installed))

      const connectionId = env.newId()
      return connectorUnit(
        env,
        {
          installed,
          kind,
          address,
          account_id: answer.account_id,
          capabilities: answer.capabilities,
          connection_id: connectionId,
          mode: 'create',
        },
        ({ record }) => {
          if (typeof installed.connected !== 'function') return record
          // The unit's value is the record, or the record with what `after` tells the connector: `after` returns the record either way.
          return {
            [TOLD]: true,
            inner: record,
            connector: installed,
            connected: {
              id: connectionId,
              account_id: answer.account_id,
              address,
              capabilities: answer.capabilities,
            },
          } satisfies Told as unknown as ConnectionRecord
        },
      )
    },
  }
}
