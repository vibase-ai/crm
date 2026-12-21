import { sql, type SqlBool } from 'kysely'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { messages } from '../resources/messages.js'
import { resourceOperations } from '../registry.js'
import { ApiError } from '../errors.js'
import { defineCustomObject } from '../custom/resource.js'
import type { ObjectDeclaration } from '../custom/declaration.js'
import { createVibaseRegistry } from '../operations.js'
import type { TenantOperation } from '../registry.js'
import { ScopeSet, formatScope } from '../scopes.js'
import { SURFACES, openApiPath } from '../surfaces.js'
import type { PreparedEnv } from '../storage/definition.js'
import { coldStorage } from '../test/storage.js'
import { createApp } from './app.js'

// [[DX1105]] D1: `x-vibase-scope.args` publishes the scopes an argument adds, from the declarations the server checks.
const widgets = { fields: { name: { kind: 'text', required: true } }, taggable: true } as unknown as ObjectDeclaration
const definitions = [defineCustomObject('widgets__c', widgets)]
const registry = createVibaseRegistry({ definitions })
const app = createApp({ storage: coldStorage(), registry })

type Args = Record<string, { scopes?: string[]; values?: Record<string, string[]> }>

async function documents(): Promise<Map<string, any>> {
  const byId = new Map<string, any>()
  for (const surface of SURFACES) {
    const res = await app.request(openApiPath(surface))
    expect(res.status).toBe(200)
    const d = (await res.json()) as any
    for (const item of Object.values<any>(d.paths))
      for (const o of Object.values<any>(item)) if (o.operationId) byId.set(o.operationId, o)
  }
  return byId
}

describe('x-vibase-scope.args in the OpenAPI documents (DX1105 D1)', () => {
  it('publishes the custom filters, the derived sort values and include=associations, and only where they apply', async () => {
    const docs = await documents()
    const args = (id: string): Args | undefined => docs.get(id)['x-vibase-scope'].args
    const dealScopes = ['associations:read', 'contacts:read']
    expect(args('deals.list')?.contact_id).toEqual({ scopes: dealScopes })
    expect(args('deals.list')?.linked_company_id).toEqual({ scopes: ['associations:read', 'companies:read'] })
    expect(args('deals.list')?.tag_id).toEqual({ scopes: ['associations:read', 'tags:read'] })
    expect(args('deals.list')?.sort).toBeUndefined()
    expect(args('contacts.list')?.contacted_since).toEqual({ scopes: ['interactions:read'] })
    expect(args('contacts.list')?.never_interacted).toEqual({ scopes: ['interactions:read'] })
    expect(args('contacts.list')?.sort).toEqual({
      values: { last_contacted_at: ['interactions:read'], last_interacted_at: ['interactions:read'] },
    })
    expect(args('deals.get')).toEqual({ include: { values: { associations: ['associations:read'] } } })
    expect(args('deals.aggregate')?.contact_id).toEqual({ scopes: dealScopes })
    // a custom object's tag_id comes by the same path
    expect(args('widgets__c.list')?.tag_id).toEqual({ scopes: ['associations:read', 'tags:read'] })
  })

  it('has no args key on an operation with no gated argument, and sorts scopes', async () => {
    const docs = await documents()
    expect(docs.get('tasks.create')['x-vibase-scope']).toEqual({ required: 'tasks:write' })
    expect(docs.get('pipelines.get')['x-vibase-scope']).toEqual({ required: 'pipelines:read' })
    for (const doc of docs.values()) {
      const args = doc['x-vibase-scope']?.args as Args | undefined
      if (!args) continue
      expect(Object.keys(args).length).toBeGreaterThan(0)
      for (const a of Object.values(args)) {
        const lists = a.scopes ? [a.scopes] : Object.values(a.values ?? {})
        for (const list of lists) expect(list).toEqual([...new Set(list)].sort())
      }
    }
  })
})

// Matrix 1: what is published is what the real check refuses.
const CANDIDATES = ['019a0000-0000-7000-8000-000000000001', 'x', '2026-01-01T00:00:00Z', '1', 'true']
const base = (scopes: string[]): PreparedEnv =>
  ({
    actor: { kind: 'user', id: 'u' },
    organizationId: 'o',
    scopes: ScopeSet.parse(scopes),
    now: new Date(0),
    newId: () => '019a0000-0000-7000-8000-000000000002',
    randomBytes: (n: number) => new Uint8Array(n),
  }) as unknown as PreparedEnv

async function call(op: TenantOperation, scopes: string[], query: Record<string, unknown>): Promise<ApiError | null> {
  try {
    await op.prepare(
      base(scopes),
      { params: { id: '019a0000-0000-7000-8000-000000000003' }, query, body: undefined },
      undefined,
    )
    return null
  } catch (e) {
    return e as ApiError
  }
}
const refusedForScope = (e: ApiError | null) => e instanceof ApiError && e.code === 'insufficient_scope'
const HEX64 = 'a'.repeat(64)
/** The values a refusal says it expected (`expected one of "open"|"done"`): a filter's own enum, when its schema keeps the options out of reach. */
const expectedOptions = (e: ApiError | null): string[] =>
  [...(e?.message.match(/expected one of ((?:"[^"]+"\|?)+)/)?.[1].matchAll(/"([^"]+)"/g) ?? [])].map((m) => m[1]!)

/** A filter that is only valid beside another parameter (identities' `value` is normalised by `kind`). */
const COMPANIONS: Record<string, Record<string, string>> = { 'identities.list.value': { kind: 'email' } }
const query = (op: TenantOperation, name: string, value: unknown): Record<string, unknown> => ({
  ...COMPANIONS[`${op.name}.${name}`],
  [name]: value,
})

/** The first sample value the operation's own validation lets through: the filter's enum options (from its schema or its refusal), the column grammar's `eq.<option>`, then generic guesses. */
async function sample(op: TenantOperation, name: string, all: string[]): Promise<unknown> {
  const schema = (op.request!.query!.shape as Record<string, any>)[name]
  const options: string[] = schema?.unwrap?.().options ?? []
  const guesses = [...options, ...CANDIDATES, 'example.com', 'a@example.com', HEX64]
  const tried = new Set<string>()
  for (let round = 0; round < 2; round++) {
    for (const value of [...guesses, ...guesses.map((v) => `eq.${v}`)]) {
      if (tried.has(value)) continue
      tried.add(value)
      const refusal = await call(op, all, query(op, name, value))
      if (refusal === null) return value
      if (round === 0) for (const o of expectedOptions(refusal)) if (!guesses.includes(o)) guesses.push(o)
    }
  }
  return undefined
}

/**
 * The parameters the sweep does not sample, each with why. The set of parameters it could not sample must equal this list, so a new one turns the sweep red:
 * fix `sample`, or name the parameter here with its reason.
 */
const NOT_SAMPLED: Record<string, string> = {
  'associations.list.type':
    'D6: prepare-level end type of the edge (requires read on each end), not a filter declaration',
  'associations.list.id': 'D6: names the record whose edges are listed, together with type; prepare-level',
  'associations.list.neighbour_type': 'D6: prepare-level neighbour end type',
  'inbound_endpoints.get.name':
    'a selector of the record (send exactly one of id and name), not a filter; needs the plan context',
}
const AGGREGATE_FIELD_LISTS = ['sum', 'avg', 'min', 'max', 'group_by']
const excluded = (op: TenantOperation, name: string): string | undefined =>
  op.name.endsWith('.aggregate') && AGGREGATE_FIELD_LISTS.includes(name)
    ? 'an aggregate field list, not a filter'
    : NOT_SAMPLED[`${op.name}.${name}`]

describe('published and enforced cannot disagree (DX1105 matrix 1)', () => {
  it('every published argument is refused without each of its scopes and accepted with them; nothing else is refused for a scope', async () => {
    const docs = await documents()
    const all = registry.declaredScopes()
    let published = 0
    let free = 0
    const skipped: string[] = []
    const gated = (op: TenantOperation) => /\.(list|aggregate|get)$/.test(op.name) && op.scope !== null
    for (const op of registry.operations()) {
      if (op.kind !== 'tenant' || !gated(op) || !op.request?.query) continue
      const own = formatScope(op.scope!)
      const args = (docs.get(op.name)['x-vibase-scope'].args ?? {}) as Args
      const params = Object.keys(op.request.query.shape).filter(
        (p) => !['after', 'limit', 'order', 'state'].includes(p),
      )
      const ownOnly = [own]
      for (const name of params) {
        const entry = args[name]
        const uses: [unknown, string[]][] = []
        if (entry?.scopes) {
          const value = await sample(op, name, all)
          expect(value, `${op.name} ${name} has a sample`).toBeDefined()
          uses.push([value, entry.scopes])
        } else if (entry?.values) {
          for (const [value, scopes] of Object.entries(entry.values)) uses.push([value, scopes])
          // a value not published must pass with the operation's own scope
          const shape = (op.request.query.shape as Record<string, any>)[name]
          const options: string[] = (shape?.unwrap?.().options ?? []).filter((v: string) => !(v in entry.values!))
          for (const value of options) {
            expect(refusedForScope(await call(op, ownOnly, { [name]: value })), `${op.name} ${name}=${value}`).toBe(
              false,
            )
            free++
          }
        } else if (name === 'sort') {
          // every sort value the document does not publish passes with the operation's own scope
          const shape = (op.request.query.shape as Record<string, any>)[name]
          for (const value of (shape?.unwrap?.().options ?? []) as string[]) {
            expect(refusedForScope(await call(op, ownOnly, { sort: value })), `${op.name} sort=${value}`).toBe(false)
            free++
          }
          continue
        } else {
          const value = await sample(op, name, all)
          if (value === undefined) {
            expect(
              excluded(op, name),
              `${op.name}.${name} could not be sampled and is not in the named exclusions`,
            ).toBeDefined()
            skipped.push(`${op.name}.${name}`)
            continue
          }
          expect(refusedForScope(await call(op, ownOnly, query(op, name, value))), `${op.name} ${name}`).toBe(false)
          free++
          continue
        }
        for (const [value, scopes] of uses) {
          for (const missing of scopes.filter((s) => s !== own)) {
            const grant = [own, ...scopes.filter((s) => s !== missing)]
            const refused = await call(op, grant, { [name]: value })
            expect(refusedForScope(refused), `${op.name} ${name}=${String(value)} without ${missing}`).toBe(true)
            expect(refused?.message).toContain(missing)
          }
          const granted = await call(op, [own, ...scopes], { [name]: value })
          expect(granted, `${op.name} ${name}=${String(value)} with its scopes`).toBeNull()
          published++
        }
      }
    }
    // every named exclusion was met: a stale entry (a parameter that is sampled now) is as wrong as a missing one
    const named = Object.keys(NOT_SAMPLED)
    for (const key of named) expect(skipped, `${key} is excluded but was sampled or does not exist`).toContain(key)
    expect(
      skipped.filter((k) => !named.includes(k)).every((k) => AGGREGATE_FIELD_LISTS.includes(k.split('.').pop()!)),
    ).toBe(true)
    expect(published).toBeGreaterThan(40)
    expect(free).toBeGreaterThan(300)
  })

  it('a definition with a content field used as a filter publishes it (the source no shipped resource uses)', async () => {
    // `messages` hides `preview` behind messages:read; no shipped list filters by it, so a test definition does.
    const def = {
      ...messages,
      customFilters: { ...messages.customFilters, preview: { schema: z.string(), where: () => sql<SqlBool>`1` } },
    } as unknown as Parameters<typeof resourceOperations>[0]
    const list = resourceOperations(def).find((o) => o.name === 'messages.list') as TenantOperation
    const aggregate = resourceOperations(def).find((o) => o.name === 'messages.aggregate')
    expect(list.argScopes?.preview).toEqual({ scopes: ['messages:read'] })
    if (aggregate) expect((aggregate as TenantOperation).argScopes?.preview).toEqual({ scopes: ['messages:read'] })
    const refused = await call(list, ['messages:read_metadata', 'threads:read'], { preview: 'x' })
    expect(refusedForScope(refused)).toBe(true)
    expect(await call(list, ['messages:read'], { preview: 'x' })).toBeNull()
  })
})
