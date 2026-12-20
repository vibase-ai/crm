import { z } from 'zod'
import { openToken } from '../connections/credentials.js'
import { ApiError } from '../errors.js'
import type { ControlEnv, ControlOperation } from '../registry.js'
import { endpointFactsOperation, endpointSelector, type EndpointFacts } from '../resources/inbound-endpoints.js'
import type { WebhooksRuntime } from '../webhooks/config.js'
import type { InboundSecretsPort } from './port.js'
import {
  INBOUND_OVERLAP_MS,
  generateSecret,
  refuseSecret,
  secretFormat,
  storeSecret,
  type SignedScheme,
} from './secrets.js'

// [[API1095]] D5: the three secret operations of an inbound endpoint, control operations ([[CORE337]]) under `inbound_endpoints:write`: the endpoint's facts live in the CRM database and are read before the control call (`env.read`), the secret
// in the control plane, through the port the composition builds. They address the endpoint as the rest of the resource does (1090.17): exactly one of `?id=` or `?name=` under `/meta/v1/inbound-endpoints/one`. They are never proposable (the
// secret is shown, and the authority is administration) and emit no CRM event: a secret write is audited in `control_audit` only (1095.6). The plaintext leaves only as the answer of `secret` and `rotate_secret`.

const secretAnswer = z.object({
  secret: z.string().describe("The signing secret, in the form the endpoint's scheme needs."),
  secret_set_at: z.string().describe('When this secret was written.'),
})
const rotated = z.object({
  secret: z.string().describe('The new signing secret, shown only now (read it again with `secret`).'),
  previous_valid_until: z
    .string()
    .nullable()
    .describe('The previous secret still verifies until this time (24 hours); null when the endpoint had none.'),
})
const setBody = z.strictObject({
  secret: z
    .string()
    .describe(
      'The signing secret the provider gave, or you chose: for standard_webhooks, whsec_ followed by the base64 of 24 to 64 bytes; for hmac and hmac_timestamped, 16 to 1024 visible ASCII characters. Never echoed back.',
    ),
})
const setAnswer = z.object({
  secret_set_at: z.string().describe('When the secret was written.'),
  previous_valid_until: z
    .string()
    .nullable()
    .describe('The previous secret still verifies until this time (24 hours); null when the endpoint had none.'),
})

const noSecret = (facts: EndpointFacts) =>
  new ApiError(409, 'no_secret', `inbound endpoint ${facts.name} (scheme ${facts.scheme}) has no signing secret`)

export function inboundSecretOperations(runtime: WebhooksRuntime | null): ControlOperation[] {
  const base = {
    kind: 'control' as const,
    surface: 'meta' as const,
    tags: ['inbound_endpoints'],
    validation: 'adapter' as const,
  }
  const scope = { resource: 'inbound_endpoints', action: 'write' as const }
  const path = '/inbound-endpoints/one'
  /** The store and the key, or the `501` the deployment answers (the codes the webhooks use). */
  const ready = (): { port: InboundSecretsPort; key: { bytes: Uint8Array; version: number } } => {
    if (!runtime?.inboundSecrets)
      throw new ApiError(
        501,
        'provider_not_configured',
        'inbound endpoint secrets are held in the control plane; this deployment has none',
      )
    if (!runtime.key)
      throw new ApiError(
        501,
        'webhooks_not_configured',
        'inbound endpoint secrets need a credentials key: set CREDENTIALS_KEY (base64 of 32 bytes)',
      )
    return { port: runtime.inboundSecrets, key: runtime.key }
  }
  const locate = async (env: ControlEnv, query: unknown): Promise<EndpointFacts> => {
    const { id, name } = query as z.infer<typeof endpointSelector>
    if ((id === undefined) === (name === undefined))
      throw new ApiError(400, 'validation_error', 'send exactly one of id and name')
    const facts = await env.read(endpointFactsOperation(id !== undefined ? { id } : { name: name! }))
    if (!facts) throw new ApiError(404, 'not_found', 'inbound_endpoint not found')
    return facts
  }
  const signed = (facts: EndpointFacts): SignedScheme => {
    const format = secretFormat(facts.scheme)
    if (format === null) throw noSecret(facts)
    return format
  }
  const write = (env: ControlEnv) => ({
    actorId: env.actor.id,
    now: env.now,
    newId: env.newId,
    randomBytes: env.randomBytes,
  })
  const overlapEnd = (env: ControlEnv, hadPrevious: boolean) =>
    hadPrevious ? new Date(env.now.getTime() + INBOUND_OVERLAP_MS).toISOString() : null
  return [
    {
      ...base,
      name: 'inbound_endpoints.secret',
      summary: "Read an inbound endpoint's signing secret",
      description:
        'The signing secret of a signed endpoint (hmac, hmac_timestamped or standard_webhooks), in the form its scheme needs, with when it was written: what you paste into the provider. By id or by name (exactly one of the two). 409 no_secret for a scheme none endpoint or one whose secret was not stored (rotate_secret makes it whole); 404 for an unknown or deleted endpoint; 501 without CREDENTIALS_KEY. Example: vibase inbound-endpoints secret --name github',
      method: 'get',
      path: `${path}/secret`,
      scope,
      request: { query: endpointSelector },
      response: { status: 200, schema: secretAnswer },
      run: async (env, input) => {
        const { port, key } = ready()
        const facts = await locate(env, input.query)
        signed(facts)
        const newest = await port.newest({ endpointId: facts.id })
        if (!newest) throw noSecret(facts)
        let secret: string
        try {
          secret = await openToken(key.bytes, newest.sealed)
        } catch {
          throw new ApiError(
            502,
            'secret_unreadable',
            "the stored secret cannot be opened with this deployment's CREDENTIALS_KEY",
          )
        }
        return { secret, secret_set_at: newest.createdAt }
      },
    },
    {
      ...base,
      name: 'inbound_endpoints.rotate_secret',
      summary: "Rotate an inbound endpoint's signing secret",
      description:
        'Generates a new signing secret and answers it, shown only now. The previous secret keeps verifying alongside it for 24 hours (previous_valid_until), so the provider can be switched without dropping deliveries. By id or by name (exactly one of the two). 409 no_secret for a scheme none endpoint; 404 for an unknown or deleted endpoint; 501 without CREDENTIALS_KEY. Example: vibase inbound-endpoints rotate-secret --name github',
      method: 'post',
      path: `${path}/rotate-secret`,
      scope,
      request: { query: endpointSelector },
      response: { status: 200, schema: rotated },
      run: async (env, input) => {
        const { port, key } = ready()
        const facts = await locate(env, input.query)
        const scheme = signed(facts)
        const hadPrevious = (await port.newest({ endpointId: facts.id })) !== null
        const secret = generateSecret(scheme, env.randomBytes)
        await storeSecret(port, key, write(env), facts.id, secret, 'inbound_endpoint.secret_rotated')
        return { secret, previous_valid_until: overlapEnd(env, hadPrevious) }
      },
    },
    {
      ...base,
      name: 'inbound_endpoints.set_secret',
      summary: "Set an inbound endpoint's signing secret to a value you hold",
      description:
        'Stores the secret the provider gave (or one you chose) and never echoes it. standard_webhooks needs whsec_ followed by the base64 of 24 to 64 bytes; hmac and hmac_timestamped need 16 to 1024 visible ASCII characters; anything else is 400. The previous secret keeps verifying for 24 hours (previous_valid_until). By id or by name (exactly one of the two). 409 no_secret for a scheme none endpoint; 404 for an unknown or deleted endpoint; 501 without CREDENTIALS_KEY. The CLI reads the secret from stdin, never from an argument: printf %s "$SECRET" | vibase inbound-endpoints set-secret --name github',
      method: 'post',
      path: `${path}/set-secret`,
      scope,
      request: { query: endpointSelector, body: setBody },
      response: { status: 200, schema: setAnswer },
      run: async (env, input) => {
        const { port, key } = ready()
        const facts = await locate(env, input.query)
        const scheme = signed(facts)
        const { secret } = input.body as z.infer<typeof setBody>
        refuseSecret(scheme, secret)
        const hadPrevious = (await port.newest({ endpointId: facts.id })) !== null
        const at = await storeSecret(port, key, write(env), facts.id, secret, 'inbound_endpoint.secret_set')
        return { secret_set_at: at, previous_valid_until: overlapEnd(env, hadPrevious) }
      },
    },
  ]
}
