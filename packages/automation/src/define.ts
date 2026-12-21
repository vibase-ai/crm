// `defineAutomation` (DX991 D2): the declaration, which is also the Worker's default handler.
import {
  type BuiltInEvents,
  type BuiltInEventsLists,
  type BuiltInOperations,
  builtInEvents,
  builtInOperations,
  type FilterEntry,
  isVibaseError,
  type OperationMap,
  serialiseFilter,
} from '@vibase/sdk'
import { makeClient } from './client.js'
import { checkEntry, type InboundEntry } from './inbound.js'
import { registeredName } from './registry.js'
import type {
  AutomationConfig,
  AutomationDeclaration,
  ClientEnv,
  EventTypesOf,
  OnList,
  RequireEventsRead,
  RequireInboundRead,
  ScopeOf,
} from './types.js'

const fail = (field: string, problem: string): never => {
  throw new Error(`defineAutomation: ${field} ${problem}`)
}

/** The most conditions one field takes when the tables do not say (every list takes `MAX_CONDITIONS`, 4). */
const DEFAULT_MAX = 4

type Tables = {
  events: Record<string, { list?: string }>
  operations: Record<string, { filters?: Record<string, FilterEntry> }>
}

/**
 * DX1035 D9a: `where` or `becomes` to the wire form the subscription stores: each field to its condition strings, in the order written, a field with
 * no condition left out. A shape the serialiser refuses (more conditions than the field takes, an operand that is not one) throws here, naming the field.
 * Whether a field or an operator is valid is the server's to say when the subscription is written (D4).
 */
function serialiseConditions(
  key: 'where' | 'becomes',
  value: unknown,
  types: readonly string[],
  tables: Tables,
): Record<string, string[]> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(key, 'must be an object of fields')
  const out: Record<string, string[]> = {}
  for (const [field, condition] of Object.entries(value as Record<string, unknown>)) {
    if (condition === undefined) continue
    // The strictest `max` of the lists the types name: a field a list does not filter by takes the default.
    const max = Math.min(
      ...types.map((t) => {
        const list = tables.events[t]?.list
        return (list !== undefined ? tables.operations[list]?.filters?.[field]?.max : undefined) ?? DEFAULT_MAX
      }),
    )
    try {
      const strings = serialiseFilter(field, condition, { kind: 'text', operators: [], max })
      if (strings.length > 0) out[field] = strings
    } catch (error) {
      fail(`${key}.${field}`, isVibaseError(error) ? error.message : String(error))
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function defineAutomation<
  M = BuiltInEvents,
  Ops extends OperationMap = BuiltInOperations,
  L extends { [K in keyof L]: string } = BuiltInEventsLists,
  const On extends OnList<M> = readonly (keyof M & string)[],
  const Scopes extends readonly ScopeOf<Ops>[] = readonly ScopeOf<Ops>[],
>(
  config: AutomationConfig<M, Ops, L, On, Scopes> & RequireEventsRead<Scopes> & RequireInboundRead<On, Scopes>,
): AutomationDeclaration<M, Ops, EventTypesOf<On>, Scopes> {
  const { on, scopes, where, becomes, events, operations } = config as {
    on: unknown
    scopes: unknown
    where?: unknown
    becomes?: unknown
    events?: Tables['events']
    operations?: Tables['operations']
  }
  if (!Array.isArray(on) || on.length === 0)
    fail('on', 'must be a non-empty list of event types, or of inbound() entries')
  const list = on as unknown[]
  const isEntry = (t: unknown) => typeof t === 'object' && t !== null
  if (list.some(isEntry) && !list.every(isEntry))
    fail('on', 'mixes event types and inbound() entries: use one kind in one automation (it is subscribed once)')
  const entries: InboundEntry[] = list.every(isEntry)
    ? list.map((e, i) => checkEntry(e, `defineAutomation: on[${i}]`))
    : []
  if (entries.length === 0 && list.some((t) => typeof t !== 'string' || t === ''))
    fail('on', 'must be a non-empty list of event types, or of inbound() entries')
  const repeatedEndpoint = entries.find((e, i) => entries.findIndex((x) => x.name === e.name) !== i)
  if (repeatedEndpoint !== undefined) fail('on', `names the endpoint "${repeatedEndpoint.name}" more than once`)
  const types: string[] = entries.length > 0 ? ['inbound_webhook.received'] : (on as string[])
  const repeated = types.find((t, i) => types.indexOf(t) !== i)
  if (repeated !== undefined) fail('on', `names "${repeated}" more than once`)
  if (entries.length > 0 && where !== null && typeof where === 'object' && 'endpoint' in (where as object))
    fail('where.endpoint', 'is set by inbound(): name the endpoints in on, and the deploy writes the condition')
  if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== 'string')) fail('scopes', 'must be a list of strings')

  const tables: Tables = {
    events: events ?? (builtInEvents as Tables['events']),
    operations: operations ?? (builtInOperations as unknown as Tables['operations']),
  }
  const wire = serialiseConditions('where', where, types, tables)
  const becomesWire = serialiseConditions('becomes', becomes, types, tables)

  const frozenOn = Object.freeze([...types])
  const frozenScopes = Object.freeze([...(scopes as string[])])
  const declaration = {
    kind: 'vibase.automation' as const,
    version: 1 as const,
    on: frozenOn,
    ...(entries.length > 0 ? { inbound: Object.freeze(entries) } : {}),
    scopes: frozenScopes,
    ...(wire ? { where: deepFreeze(wire) } : {}),
    ...(becomesWire ? { becomes: deepFreeze(becomesWire) } : {}),
    // The name is read at the call, not at definition: the entry registers the declaration after `defineAutomation` returned it.
    client: (env: ClientEnv) => makeClient<Ops>(env, operations as never, registeredName(frozen)),
  }
  const frozen = Object.freeze(declaration)
  return frozen as unknown as AutomationDeclaration<M, Ops, EventTypesOf<On>, Scopes>
}

function deepFreeze(record: Record<string, string[]>): Record<string, readonly string[]> {
  for (const list of Object.values(record)) Object.freeze(list)
  return Object.freeze(record)
}
