import { sealToken } from '../connections/credentials.js'
import { ApiError } from '../errors.js'
import { ROTATION_OVERLAP_MS } from '../webhooks/secrets.js'
import type { InboundSecretsPort } from './port.js'

// [[API1095]] D5 (1095.3, 1095.5): the signing secret of an inbound endpoint. A `standard_webhooks` secret is `whsec_` + base64 of 32 random bytes (the key is the decoded bytes, as `webhooks/secrets.ts` makes it); an `hmac` or
// `hmac_timestamped` secret is the lower-case hex of 32 random bytes, 64 printable ASCII characters whose UTF-8 bytes are the key (1095.14), as GitHub, Shopify, Stripe and Tally use theirs. Sealed with `sealToken` under `CREDENTIALS_KEY`.
// The plaintext leaves this module only as the answer of `secret` and `rotate_secret`, and a generated secret is never logged.

export type SignedScheme = 'hmac' | 'hmac_timestamped' | 'standard_webhooks'
export const isSigned = (scheme: string): scheme is SignedScheme =>
  scheme === 'hmac' || scheme === 'hmac_timestamped' || scheme === 'standard_webhooks'

/**
 * The secret format an endpoint of `scheme` holds, or null when it holds none ([[API1093]] 1093.2): a signed scheme's own, and the `hmac` format for a connector's callback (`integration`): printable ASCII bytes the callback is given as they are.
 * An endpoint made unsigned (`none`, `signed: false`) holds none.
 */
export const secretFormat = (scheme: string): SignedScheme | null =>
  isSigned(scheme) ? scheme : scheme === 'integration' ? 'hmac' : null

/** The previous secret keeps verifying for this long after a rotation or a replacement: the webhooks' overlap, one constant. */
export const INBOUND_OVERLAP_MS = ROTATION_OVERLAP_MS
export const STANDARD_PREFIX = 'whsec_'
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

/** A fresh secret in the format of `scheme`, from the injected random source (so a golden run is deterministic). */
export function generateSecret(scheme: SignedScheme, randomBytes: (n: number) => Uint8Array): string {
  const bytes = randomBytes(32)
  return scheme === 'standard_webhooks' ? STANDARD_PREFIX + btoa(String.fromCharCode(...bytes)) : hex(bytes)
}

/** Whether `secret` is a value `scheme` can sign with (1095.5): `whsec_` + base64 of 24 to 64 bytes for `standard_webhooks`, 16 to 1024 visible ASCII characters for the others. */
export function secretFits(scheme: SignedScheme, secret: string): boolean {
  if (scheme === 'standard_webhooks') {
    if (!secret.startsWith(STANDARD_PREFIX)) return false
    const body = secret.slice(STANDARD_PREFIX.length)
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 !== 0) return false
    const bytes = (body.length / 4) * 3 - (body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0)
    return bytes >= 24 && bytes <= 64
  }
  return /^[\x21-\x7e]{16,1024}$/.test(secret)
}

/** The 400 a secret that does not fit its scheme answers. */
export function refuseSecret(scheme: SignedScheme, secret: unknown): asserts secret is string {
  if (typeof secret === 'string' && secretFits(scheme, secret)) return
  throw new ApiError(
    400,
    'validation_error',
    scheme === 'standard_webhooks'
      ? 'secret must be whsec_ followed by the base64 of 24 to 64 bytes for scheme standard_webhooks'
      : `secret must be 16 to 1024 visible ASCII characters (no spaces) for scheme ${scheme}`,
  )
}

/** The secret sealed under the credentials key, with its own IV from the injected random source. */
export const sealSecret = (key: Uint8Array, secret: string, randomBytes: (n: number) => Uint8Array): Promise<string> =>
  sealToken(key, secret, randomBytes(12))

/** What a control write needs of the call: who, when, and the ids of the two rows. */
export interface SecretWrite {
  actorId: string
  now: Date
  newId: () => string
  randomBytes: (n: number) => Uint8Array
}

/** Seals `secret` and appends it, with its audit row, through the port. */
export async function storeSecret(
  port: InboundSecretsPort,
  key: { bytes: Uint8Array; version: number },
  w: SecretWrite,
  endpointId: string,
  secret: string,
  action: 'inbound_endpoint.secret_generated' | 'inbound_endpoint.secret_rotated' | 'inbound_endpoint.secret_set',
): Promise<string> {
  const at = w.now.toISOString()
  await port.write({
    endpointId,
    secretId: w.newId(),
    auditId: w.newId(),
    actorId: w.actorId,
    sealed: await sealSecret(key.bytes, secret, w.randomBytes),
    keyVersion: key.version,
    action,
    now: at,
  })
  return at
}
