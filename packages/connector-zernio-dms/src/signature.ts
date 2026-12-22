// Standard Webhooks verification of a Zernio v2 delivery (CHN213 D15): `webhook-id`, `webhook-timestamp` (Unix seconds) and `webhook-signature` (one or more space-separated `v1,<base64>` entries, each the HMAC-SHA256 of
// `<id>.<timestamp>.<raw body>`), keyed with the base64-decoded bytes after `whsec_`. A secret that is not `whsec_` plus valid base64 signs as the UTF-8 bytes of the whole text, as Zernio does.
import { base64Decode, hmac, timingSafeEqual } from '@vibase/connector'

/** The tolerance either way, in seconds: Standard Webhooks' five minutes. */
export const TOLERANCE_SECONDS = 300

const enc = new TextEncoder()

/** The HMAC key of a `whsec_` secret. */
export function keyOf(secret: string): Uint8Array {
  if (secret.startsWith('whsec_')) {
    const decoded = base64Decode(secret.slice('whsec_'.length))
    if (decoded !== null && decoded.byteLength > 0) return decoded
  }
  return enc.encode(secret)
}

export type SignatureVerdict = { ok: true } | { ok: false; reason: 'missing_header' | 'stale' | 'mismatch' }

/** Checks one delivery over its raw bytes. `nowSeconds` is the clock, a parameter so a published test vector can be verified. Every `v1` entry is compared, so the time does not say which one matched. */
export async function verifyStandardWebhook(input: {
  id: string | null
  timestamp: string | null
  signature: string | null
  body: Uint8Array
  secret: string
  nowSeconds: number
}): Promise<SignatureVerdict> {
  const { id, timestamp, signature } = input
  if (!id || !timestamp || !signature) return { ok: false, reason: 'missing_header' }
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'missing_header' }
  if (Math.abs(input.nowSeconds - Number(timestamp)) > TOLERANCE_SECONDS) return { ok: false, reason: 'stale' }
  const prefix = enc.encode(`${id}.${timestamp}.`)
  const signed = new Uint8Array(prefix.byteLength + input.body.byteLength)
  signed.set(prefix, 0)
  signed.set(input.body, prefix.byteLength)
  const expected = await hmac('SHA-256', keyOf(input.secret), signed, 'base64')
  let matched = false
  for (const part of signature.split(' ')) {
    if (!part.startsWith('v1,')) continue
    if (timingSafeEqual(expected, part.slice(3))) matched = true
  }
  return matched ? { ok: true } : { ok: false, reason: 'mismatch' }
}
