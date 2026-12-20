// Test-only: never import from non-test code. The harness of the inbound webhook receipt suites ([[API1091]]): the D1 engine, an in-memory object store, the real REST app on a registry built the way composition builds it (`createVibaseRegistry`),
// callers with explicit token scopes, and `receive`, a seam that does what the ingress ([[API1096]]) does for one delivery without a request: it puts the body and headers objects in the store and then runs the receipt write program.
import { uuidv7 } from '@vibase/storage'
import type { InstalledConnector } from '../connections/installed.js'
import { receiptKeys, recordReceiptOperation, type ReceiptOutcome } from '../inbound/receipts.js'
import { memoryObjectStore, type ObjectStore } from '../objects/store.js'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import type { WebhooksRuntime } from '../webhooks/config.js'
import { openD1Engine, type Engine } from './engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from './user-auth.js'

export const READ_METADATA = ['inbound_webhooks:read_metadata']
export const READ = ['inbound_webhooks:read']
export const WRITE = ['inbound_webhooks:write']
export const ALL = [
  'inbound_webhooks:read',
  'inbound_webhooks:write',
  'inbound_endpoints:read',
  'inbound_endpoints:write',
  'events:read',
]

export interface Res {
  status: number
  text: string
  body: any
}
export interface ReceiveOptions {
  body?: string | Uint8Array
  headers?: Record<string, string>
  contentType?: string
  eventId?: string | null
  verified?: boolean
  at?: Date
  /** Do not write the two objects (a row whose objects are missing). */
  noObjects?: boolean
  /** Who runs the program: the endpoint's agent (default, as the ingress does) or the engine's user, to prove the program attributes to the endpoint whoever calls it. */
  caller?: 'endpoint' | 'user'
}
export interface ReceiptsKit {
  e: Engine
  objects: ObjectStore
  app: ReturnType<typeof createApp>
  call(
    who: { as?: 'user' | 'agent'; id?: string; scopes?: string[] },
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Res>
  /** An owner holding every receipt and endpoint scope unless `scopes` says otherwise. */
  owner(method: string, path: string, body?: unknown, scopes?: string[]): Promise<Res>
  /** Creates an endpoint of scheme none (or as given) and returns the record. */
  endpoint(name: string, extra?: Record<string, unknown>): Promise<any>
  /** What the ingress does for one delivery: the objects, then the write program as the endpoint's agent. The stored receipt id is `id`. */
  receive(
    endpointId: string,
    opts?: ReceiveOptions,
  ): Promise<{ id: string; outcome: ReceiptOutcome; keys: ReturnType<typeof receiptKeys> }>
  reset(): Promise<void>
  close(): Promise<void>
}

export async function openReceiptsKit(
  opts: {
    webhooks?: Partial<WebhooksRuntime>
    objects?: ObjectStore
    /** [[API1093]]: the installed connectors the registry resolves integrations and capture's normalizer through. */
    connectors?: readonly InstalledConnector[]
  } = {},
): Promise<ReceiptsKit> {
  const e = await openD1Engine()
  const objects = opts.objects ?? memoryObjectStore()
  const build = () =>
    createApp({
      registry: createVibaseRegistry({
        webhooks: { key: null, allowInsecureUrls: false, ...opts.webhooks },
        ...(opts.connectors ? { connectors: opts.connectors } : {}),
      }),
      storage: () => e.binding,
      userAuthenticator: fakeUserAuthenticator(),
      objects,
    })
  const kit = {} as ReceiptsKit
  Object.assign(kit, {
    e,
    objects,
    app: build(),
    async reset() {
      await e.reset()
      for (const key of await objects.list('')) await objects.delete(key)
      kit.app = build()
    },
    async call(
      who: { as?: 'user' | 'agent'; id?: string; scopes?: string[] },
      method: string,
      path: string,
      body?: unknown,
    ) {
      const token = mintTestUserToken({
        userId: who.id ?? (who.as === 'agent' ? e.agentId : e.userId),
        organizationId: e.organizationId,
        scopes: who.scopes ?? ALL,
        kind: who.as ?? 'user',
      })
      const res = await kit.app.request(`https://vibase.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      return { status: res.status, text, body: text ? JSON.parse(text) : null }
    },
    owner: (method: string, path: string, body?: unknown, scopes?: string[]) =>
      kit.call({ as: 'user', ...(scopes ? { scopes } : {}) }, method, path, body),
    async endpoint(name: string, extra: Record<string, unknown> = {}) {
      const r = await kit.owner('POST', '/meta/v1/inbound-endpoints', { name, scheme: 'none', ...extra })
      if (r.status !== 201) throw new Error(`endpoint create failed ${r.status}: ${r.text}`)
      return r.body
    },
    receive: (endpointId: string, o: ReceiveOptions = {}) => receiveOn(e, objects, endpointId, o),
    close: () => e.close(),
  })
  return kit
}

/** What the ingress does for one delivery: the objects, then the write program as the endpoint's agent. Usable on any engine (the webhook kit's too). */
export async function receiveOn(e: Engine, objects: ObjectStore, endpointId: string, o: ReceiveOptions = {}) {
  const at = o.at ?? new Date('2026-10-22T10:00:00.000Z')
  const id = uuidv7(at)
  const keys = receiptKeys(e.organizationId, endpointId, id)
  const body = o.body ?? '{"ok":true}'
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  if (!o.noObjects) {
    await objects.put(keys.body, bytes)
    await objects.put(keys.headers, JSON.stringify(o.headers ?? {}))
  }
  const op = recordReceiptOperation(
    e.env({
      now: at,
      ...(o.caller === 'user' ? {} : { actor: { id: endpointId, kind: 'agent' as const } }),
      newId: () => uuidv7(at),
    }),
    {
      id,
      endpointId,
      verified: o.verified ?? false,
      providerEventId: o.eventId ?? null,
      contentType: o.contentType ?? 'application/json',
      sizeBytes: bytes.byteLength,
      storageKey: keys.prefix,
    },
  )
  const result = await e.runAs(
    { kind: 'tenant', actorId: o.caller === 'user' ? e.userId : endpointId, organizationId: e.organizationId },
    op,
  )
  return { id, outcome: result.value, keys }
}
