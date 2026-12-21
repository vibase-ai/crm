// Test-only: never import from non-test code. The harness of the inbound ingress suites ([[API1096]]): the inbound kit (real REST app, D1 engine, control store with the sealed secrets), an in-memory object store, an injected
// clock and a log sink, and `post`, which calls `handleInboundIngress` with a real Request and the kit's ports (any of which a test may replace for one call).
import { createHmac } from 'node:crypto'
import { uuidv7 } from '@vibase/storage'
import type { InstalledConnector } from '../connections/installed.js'
import type { RateLimiter } from '../forms/ingress.js'
import { handleInboundIngress, type InboundIngressPorts } from '../inbound/ingress.js'
import { receiptKeys } from '../inbound/receipts.js'
import { memoryObjectStore, type ObjectStore } from '../objects/store.js'
import { KEY_BYTES, openInboundKit, type InboundKit } from './inbound-kit.js'

export const T0 = Date.parse('2026-12-20T10:00:00.000Z')
export interface PostOptions {
  method?: string
  body?: string | Uint8Array | null
  headers?: Record<string, string>
  /** `null`: no Content-Type header. Default `application/json`. */
  contentType?: string | null
  /** Send the body as a stream with no Content-Length (it can grow while read). */
  stream?: boolean
  /** Replaces ports for this call only. */
  ports?: Partial<InboundIngressPorts>
}
export interface IngressKit {
  k: InboundKit
  objects: ObjectStore
  lines: string[]
  /** The `access-control-*` header names of every answer so far: the ingress sets none (D15). */
  cors: string[]
  clock: { now: number }
  post(publicId: string, o?: PostOptions): Promise<Response>
  /** A fresh endpoint of the given declaration, with its newest secret. */
  endpoint(body: Record<string, unknown>): Promise<{ ep: any; secret: string | null }>
  /** Every object key in the store. */
  keys(): Promise<string[]>
  receipts(): Promise<Record<string, any>[]>
  reset(): Promise<void>
  close(): Promise<void>
}

export async function openIngressKit(
  opts: { key?: Uint8Array | null; connectors?: readonly InstalledConnector[] } = {},
): Promise<IngressKit> {
  const clock = { now: T0 }
  const objects = memoryObjectStore()
  const k = await openInboundKit({
    clock: () => new Date(clock.now),
    objects,
    ...(opts.key !== undefined ? { key: opts.key } : {}),
    ...(opts.connectors ? { connectors: opts.connectors } : {}),
  })
  const lines: string[] = []
  const cors: string[] = []
  const portsOf = (): InboundIngressPorts => ({
    binding: k.e.binding,
    organizationId: k.e.organizationId,
    objects,
    clock: () => new Date(clock.now),
    newId: () => uuidv7(new Date(clock.now)),
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    secrets: k.port,
    ...(opts.connectors ? { connectors: opts.connectors } : {}),
    key: opts.key === null ? null : { bytes: opts.key ?? KEY_BYTES, version: 3 },
    log: (line) => {
      lines.push(line)
    },
  })
  const kit: IngressKit = {
    k,
    objects,
    lines,
    cors,
    clock,
    async post(publicId, o = {}) {
      const headers: Record<string, string> = { ...(o.headers ?? {}) }
      if (o.contentType !== null) headers['content-type'] ??= o.contentType ?? 'application/json'
      const method = o.method ?? 'POST'
      const raw = o.body === undefined ? '{"ok":true}' : o.body
      const init: RequestInit & { duplex?: 'half' } = { method, headers }
      if (method !== 'GET' && method !== 'HEAD' && raw !== null) {
        const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw
        if (o.stream) {
          init.body = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(bytes)
              c.close()
            },
          })
          init.duplex = 'half'
        } else init.body = bytes as BodyInit
      }
      const res = await handleInboundIngress(
        { ...portsOf(), ...(o.ports ?? {}) },
        new Request(`https://vibase.test/in/${publicId}`, init),
        { publicId },
      )
      for (const [name] of res.headers) if (name.startsWith('access-control-')) cors.push(name)
      return res
    },
    async endpoint(body) {
      const ep = await k.create(body)
      return { ep, secret: await k.stored(ep.id) }
    },
    keys: () => objects.list(''),
    receipts: () => k.crm('select * from inbound_webhooks order by id'),
    async reset() {
      clock.now = T0
      await k.reset()
      for (const key of await objects.list('')) await objects.delete(key)
      lines.length = 0
      cors.length = 0
    },
    close: () => k.close(),
  }
  return kit
}

/** A limiter that allows `limit` calls per key and records every key it was asked about. */
export function countingLimiter(limit: number): RateLimiter & { keys: string[] } {
  const seen = new Map<string, number>()
  const keys: string[] = []
  return {
    keys,
    async limit({ key }) {
      keys.push(key)
      const n = (seen.get(key) ?? 0) + 1
      seen.set(key, n)
      return { success: n <= limit }
    },
  }
}

export const hmacHex = (secret: string, data: string | Uint8Array) =>
  createHmac('sha256', Buffer.from(secret, 'utf8')).update(data).digest('hex')
export const hmacB64 = (secret: string, data: string | Uint8Array) =>
  createHmac('sha256', Buffer.from(secret, 'utf8')).update(data).digest('base64')
/** The Standard Webhooks signing key: the decoded bytes of `whsec_<base64>`. */
export const whKey = (secret: string) => Buffer.from(secret.slice('whsec_'.length), 'base64')
export const GH = {
  name: 'gh',
  scheme: 'hmac',
  signature_header: 'X-Hub-Signature-256',
  signature_encoding: 'hex',
  signature_prefix: 'sha256=',
  event_id_header: 'X-GitHub-Delivery',
}
export const keysOf = (organizationId: string, endpointId: string, id: string) =>
  receiptKeys(organizationId, endpointId, id)
