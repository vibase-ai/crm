// The helpers a verify callback needs (D33, 1093): HMAC over bytes, a comparison that does not stop at the first difference, and the two text encodings of bytes. Plain functions over Web Crypto, so they run in Node and workerd alike.

const enc = new TextEncoder()
const bytesOf = (v: string | Uint8Array): Uint8Array => (typeof v === 'string' ? enc.encode(v) : v)

/** Lower-case hex of `bytes`. */
export function hexEncode(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The bytes of a hex string (either case), or `null` when it is not an even-length run of hex digits. */
export function hexDecode(text: string): Uint8Array | null {
  return /^(?:[0-9a-fA-F]{2})*$/.test(text)
    ? Uint8Array.from(text.match(/../g) ?? [], (b) => Number.parseInt(b, 16))
    : null
}

/** Standard padded base64 of `bytes`. */
export function base64Encode(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

/** The bytes of a standard padded base64 string, or `null` when it is not one. */
export function base64Decode(text: string): Uint8Array | null {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) return null
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
}

/**
 * The HMAC of `data` under `key` (strings are UTF-8), SHA-256 or SHA-1, as hex or base64. SHA-1 is for providers that still sign with it.
 * Compare the answer with `timingSafeEqual`, never with `===`.
 */
export async function hmac(
  algorithm: 'SHA-256' | 'SHA-1',
  key: string | Uint8Array,
  data: string | Uint8Array,
  encoding: 'hex' | 'base64',
): Promise<string> {
  const k = await crypto.subtle.importKey(
    'raw',
    bytesOf(key) as BufferSource,
    { name: 'HMAC', hash: algorithm },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, bytesOf(data) as BufferSource))
  return encoding === 'hex' ? hexEncode(mac) : base64Encode(mac)
}

/** Whether `a` and `b` hold the same bytes (strings are UTF-8): false at once for different lengths, and otherwise a comparison that looks at every byte whatever the first difference. */
export function timingSafeEqual(a: string | Uint8Array, b: string | Uint8Array): boolean {
  const x = bytesOf(a)
  const y = bytesOf(b)
  if (x.byteLength !== y.byteLength) return false
  let diff = 0
  for (let i = 0; i < x.byteLength; i++) diff |= x[i]! ^ y[i]!
  return diff === 0
}
