// Type-level tests (DX1105 D4, D5), run by `pnpm -C packages/automation typecheck`. Each negative has a positive sibling.
import type { Client, OperationTable } from '@vibase/sdk'
import { defineAutomation } from './index.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

type Agg = {
  fields: { sum: 'amount'; avg: never; min: never; max: never; group_by: never }
  kinds: { amount: 'integer' }
  money: Record<never, never>
}
// A map as `vibase gen types` writes it after DX1105: a filter that needs scopes, a sort value that does, an include value that does.
type Base = { proposable: false; item: { id: string } }
type FixtureOps = {
  'deals.list': Base & {
    namespace: 'deals'
    method: 'list'
    args: { pipeline_id?: string; contact_id?: string; sort?: 'id' | 'name' | 'last_contacted_at' }
    result: { data: { id: string }[] }
    scope: 'deals:read'
    paginated: true
    arg_scopes: { contact_id: 'contacts:read' | 'associations:read' }
    value_scopes: { sort: { last_contacted_at: 'interactions:read' } }
  }
  'deals.aggregate': Base & {
    namespace: 'deals'
    method: 'aggregate'
    args: { pipeline_id?: string; contact_id?: string }
    result: { count: number }
    scope: 'deals:read'
    paginated: false
    aggregate: Agg
    arg_scopes: { contact_id: 'contacts:read' | 'associations:read' }
  }
  'deals.get': Base & {
    namespace: 'deals'
    method: 'get'
    args: { id: string; include?: 'associations' }
    result: { id: string }
    scope: 'deals:read'
    paginated: false
    value_scopes: { include: { associations: 'associations:read' } }
  }
  'deals.create': {
    namespace: 'deals'
    method: 'create'
    args: { name: string }
    result: { id: string }
    scope: 'deals:write'
    proposable: true
    paginated: false
  }
  // a proposable operation with a gated argument (none exists today; the fixture pins D5)
  'deals.import': {
    namespace: 'deals'
    method: 'import'
    args: { name: string; contact_id?: string }
    result: { id: string }
    scope: 'deals:write'
    proposable: true
    paginated: false
    arg_scopes: { contact_id: 'contacts:read' }
  }
  'action_requests.create': {
    namespace: 'action_requests'
    method: 'create'
    args: { operation: string; arguments: unknown; reason: string }
    result: { id: string; operation: string; arguments: unknown; reason: string }
    proposable: false
    paginated: false
    scope: null
  }
  // a workspace custom object's tag_id
  'widgets__c.list': Base & {
    namespace: 'widgets__c'
    method: 'list'
    args: { tag_id?: string; name?: string }
    result: { data: { id: string }[] }
    scope: 'widgets__c:read'
    paginated: true
    arg_scopes: { tag_id: 'tags:read' | 'associations:read' }
  }
  'contacts.read': Base & {
    namespace: 'contacts'
    method: 'read'
    args: { id: string }
    result: { id: string }
    scope: 'contacts:read'
    paginated: false
  }
  'tags.read': Base & {
    namespace: 'tags'
    method: 'read'
    args: { id: string }
    result: { id: string }
    scope: 'tags:read'
    paginated: false
  }
  'associations.read': Base & {
    namespace: 'associations'
    method: 'read'
    args: { id: string }
    result: { id: string }
    scope: 'associations:read'
    paginated: false
  }
  'interactions.read': Base & {
    namespace: 'interactions'
    method: 'read'
    args: { id: string }
    result: { id: string }
    scope: 'interactions:read'
    paginated: false
  }
}
declare const fixture: OperationTable<FixtureOps>
const env = { VIBASE_URL: 'u' }
const on = ['contact.created'] as const
const client = (...scopes: string[]) => scopes

const only = defineAutomation({ on, scopes: ['events:read', 'deals:read'], operations: fixture }).client(env)
const full = defineAutomation({
  on,
  scopes: [
    'events:read',
    'deals:read',
    'contacts:read',
    'associations:read',
    'interactions:read',
    'tags:read',
    'widgets__c:read',
  ],
  operations: fixture,
}).client(env)
void client

// D4: an ungranted argument is a type error naming the scopes, on the call, `.all` and the aggregate; ungated arguments stay usable.
export async function ungrantedArgument() {
  await only.deals.list({ pipeline_id: 'p' })
  await only.deals.list({ pipeline_id: 'p', sort: 'name' })
  // @ts-expect-error contact_id needs contacts:read and associations:read
  await only.deals.list({ contact_id: 'c' })
  // @ts-expect-error .all follows the narrowed shape
  for await (const _ of only.deals.list.all({ contact_id: 'c' })) void _
  // @ts-expect-error the aggregate's method follows the narrowed shape
  await only.deals.aggregate({ contact_id: 'c' })
  await only.deals.aggregate({ pipeline_id: 'p', sum: 'amount' })
}
export async function grantedArgument() {
  await full.deals.list({ contact_id: 'c' })
  for await (const _ of full.deals.list.all({ contact_id: 'c' })) void _
  await full.deals.aggregate({ contact_id: 'c' })
}
// the message names exactly the missing scopes
declare const onlyList: Parameters<typeof only.deals.list>[0]
export const missingNamed: Equals<
  NonNullable<NonNullable<typeof onlyList>['contact_id']>,
  { readonly 'missing scope': 'contacts:read' | 'associations:read' }
> = true
const partial = defineAutomation({
  on,
  scopes: ['events:read', 'deals:read', 'contacts:read'],
  operations: fixture,
}).client(env)
declare const partialList: Parameters<typeof partial.deals.list>[0]
export const missingOnlyWhatIsMissing: Equals<
  NonNullable<NonNullable<typeof partialList>['contact_id']>,
  { readonly 'missing scope': 'associations:read' }
> = true
// the extent is pinned on a workspace custom object's tag_id
const widgetReader = defineAutomation({ on, scopes: ['events:read', 'widgets__c:read'], operations: fixture }).client(
  env,
)
export async function workspaceTag() {
  await widgetReader.widgets__c.list({ name: 'n' })
  // @ts-expect-error tag_id needs tags:read and associations:read
  await widgetReader.widgets__c.list({ tag_id: 't' })
  await full.widgets__c.list({ tag_id: 't' })
}

// D4: an ungranted value is removed from the union, and the scope joins it.
export async function ungrantedValue() {
  await only.deals.list({ sort: 'id' })
  // @ts-expect-error sort=last_contacted_at needs interactions:read
  await only.deals.list({ sort: 'last_contacted_at' })
  await full.deals.list({ sort: 'last_contacted_at' })
  await only.deals.get({ id: 'x' })
  // @ts-expect-error include=associations needs associations:read
  await only.deals.get({ id: 'x', include: 'associations' })
  await full.deals.get({ id: 'x', include: 'associations' })
}
declare const sortArg: NonNullable<Parameters<typeof only.deals.list>[0]>['sort']
export const sortUnion: Equals<
  typeof sortArg,
  'id' | 'name' | { readonly 'missing scope': 'interactions:read' } | undefined
> = true

// D5: .propose takes the un-narrowed shape; the plain shape is unchecked.
const writer = defineAutomation({ on, scopes: ['events:read', 'deals:write'], operations: fixture }).client(env)
export async function proposeUnchanged() {
  // .propose is not narrowed by arg_scopes: the author is not yet told at the call (the server checks at approval, AGT8 D34)
  await writer.deals.import.propose({ name: 'n', contact_id: 'c' }, { reason: 'r' })
  // @ts-expect-error the direct call is narrowed
  await writer.deals.import({ name: 'n', contact_id: 'c' })
  await writer.deals.create.propose({ name: 'n' }, { reason: 'r' })
}

// A map generated before DX1105 has no arg_scopes: arguments are unchecked.
type OldOps = {
  'deals.list': Base & {
    namespace: 'deals'
    method: 'list'
    args: { contact_id?: string }
    result: { data: { id: string }[] }
    scope: 'deals:read'
    paginated: true
  }
}
declare const oldMap: OperationTable<OldOps>
const old = defineAutomation({ on, scopes: ['events:read', 'deals:read'], operations: oldMap }).client(env)
export const oldUnchecked = old.deals.list({ contact_id: 'c' })

// The plain SDK client takes a gated argument with no grant (DX993 D7).
declare const plain: Client<FixtureOps>
export const plainUnchecked = plain.deals.list({ contact_id: 'c', sort: 'last_contacted_at' })
