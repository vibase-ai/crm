// Test-only: never import from non-test code. The harness of the inbound endpoint secret suites ([[API1095]]): the D1 engine as the CRM database, a migrated control database holding the inbound secret store, the real REST app on a registry built
// with that store and a credentials key, an owner (a user) or an agent with explicit token scopes, and raw readers of both databases. `failWrites` makes the secret port's write refuse, for the failure-injection cases.
import { uuidv7 } from '@vibase/storage'
import { inboundSecretStore, openControlDb, webhookStore, type D1Like } from '@vibase/storage-d1'
import { clearD1, openLocalD1, type LocalD1 } from '@vibase/storage-d1/test'
import { openToken } from '../connections/credentials.js'
import type { InstalledConnector } from '../connections/installed.js'
import type { InboundSecretsPort } from '../inbound/port.js'
import type { ObjectStore } from '../objects/store.js'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import type { WebhooksRuntime } from '../webhooks/config.js'
import { openD1Engine, type Engine } from './engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from './user-auth.js'
import { KEY_BYTES } from './webhook-kit.js'

export { KEY_BYTES }
export const OWNER = [
  'inbound_endpoints:read',
  'inbound_endpoints:write',
  'agents:read',
  'events:read',
  'schema:read',
  'tasks:read',
]
export interface Res {
  status: number
  text: string
  body: any
}
export interface InboundKit {
  e: Engine
  control: D1Like
  port: InboundSecretsPort
  /** Set to make `port.write` throw (the control plane being down). */
  failWrites: { on: boolean }
  /** The log lines (`console.error` and `console.warn`) written while a call ran. */
  logs: string[]
  app: ReturnType<typeof createApp>
  call(
    who: { as?: 'user' | 'agent'; id?: string; scopes?: string[] },
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Res>
  owner(method: string, path: string, body?: unknown, scopes?: string[]): Promise<Res>
  /** Creates an endpoint as the owner and asserts a 201. */
  create(body: Record<string, unknown>): Promise<any>
  ctl<T = Record<string, any>>(sqlText: string, ...binds: unknown[]): Promise<T[]>
  crm<T = Record<string, any>>(sqlText: string, ...binds: unknown[]): Promise<T[]>
  /** The plaintext of the newest stored secret of an endpoint (unsealed with the kit's key), or null. */
  stored(endpointId: string): Promise<string | null>
  /** Every stored secret of an endpoint, oldest first, unsealed. */
  storedAll(endpointId: string): Promise<string[]>
  close(): Promise<void>
  reset(): Promise<void>
}

export const ONE = '/meta/v1/inbound-endpoints/one'
export const BASE = '/meta/v1/inbound-endpoints'
export const HMAC = {
  scheme: 'hmac',
  signature_header: 'X-Hub-Signature-256',
  signature_encoding: 'hex',
  signature_prefix: 'sha256=',
}

export async function openInboundKit(
  opts: {
    key?: Uint8Array | null
    version?: number
    clock?: () => Date
    withPort?: boolean
    objects?: ObjectStore
    /** [[API1093]]: the installed connectors the registry resolves integrations through. */
    connectors?: readonly InstalledConnector[]
  } = {},
): Promise<InboundKit> {
  const e = await openD1Engine()
  const local: LocalD1 = await openLocalD1(['control'], { control: ['control'] })
  const control = local.bindings.control!
  const store = inboundSecretStore(openControlDb(control))
  const failWrites = { on: false }
  const port: InboundSecretsPort = {
    ...store,
    write: (a) => (failWrites.on ? Promise.reject(new Error('control plane down')) : store.write(a)),
  }
  const key = opts.key === null ? null : { bytes: opts.key ?? KEY_BYTES, version: opts.version ?? 3 }
  const runtime: WebhooksRuntime = {
    key,
    allowInsecureUrls: false,
    port: webhookStore(openControlDb(control)),
    ...(opts.withPort === false ? {} : { inboundSecrets: port }),
  }
  const registry = createVibaseRegistry({
    webhooks: runtime,
    ...(opts.connectors ? { connectors: opts.connectors } : {}),
  })
  const clock = opts.clock ?? (() => new Date())
  const kit = {} as InboundKit
  const logs: string[] = []
  const build = () =>
    createApp({
      registry,
      storage: () => e.binding,
      userAuthenticator: fakeUserAuthenticator(),
      clock,
      newId: () => uuidv7(clock()),
      ...(opts.objects ? { objects: opts.objects } : {}),
    })
  const read = async (db: D1Like, sqlText: string, binds: unknown[]) =>
    ((
      await db
        .prepare(sqlText)
        .bind(...binds)
        .all()
    ).results ?? []) as any[]
  Object.assign(kit, {
    e,
    control,
    port,
    failWrites,
    logs,
    app: build(),
    async reset() {
      await e.reset()
      await clearD1(control)
      failWrites.on = false
      logs.length = 0
      kit.app = build()
    },
    async call(
      who: { as?: 'user' | 'agent'; id?: string; scopes?: string[] },
      method: string,
      path: string,
      body?: unknown,
    ): Promise<Res> {
      const token = mintTestUserToken({
        userId: who.id ?? (who.as === 'agent' ? e.agentId : e.userId),
        organizationId: e.organizationId,
        scopes: who.scopes ?? OWNER,
        kind: who.as ?? 'user',
      })
      const spies = (['error', 'warn', 'log'] as const).map((level) => {
        const original = console[level]
        console[level] = (...args: unknown[]) => {
          logs.push(args.map(String).join(' '))
        }
        return () => {
          console[level] = original
        }
      })
      try {
        const res = await kit.app.request(path, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        const text = await res.text()
        return { status: res.status, text, body: text ? JSON.parse(text) : null }
      } finally {
        for (const restore of spies) restore()
      }
    },
    owner: (method: string, path: string, body?: unknown, scopes?: string[]) =>
      kit.call({ as: 'user', ...(scopes ? { scopes } : {}) }, method, path, body),
    async create(body: Record<string, unknown>) {
      const r = await kit.owner('POST', BASE, body)
      if (r.status !== 201) throw new Error(`create failed ${r.status}: ${r.text}`)
      return r.body
    },
    ctl: (sqlText: string, ...binds: unknown[]) => read(control, sqlText, binds),
    crm: (sqlText: string, ...binds: unknown[]) => read(e.d1!, sqlText, binds),
    async storedAll(endpointId: string) {
      const rows = await read(
        control,
        'select sealed from inbound_endpoint_secrets where endpoint_id = ? order by created_at, id',
        [endpointId],
      )
      return Promise.all(rows.map((r) => openToken(key!.bytes, r.sealed as string)))
    },
    async stored(endpointId: string) {
      const all = await kit.storedAll(endpointId)
      return all.length === 0 ? null : all[all.length - 1]!
    },
    close: async () => {
      await e.close()
      await local.dispose()
    },
  })
  return kit
}
