import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { analyseDocuments, emitOperations, emitTypes } from '@vibase/sdk/emit'

// DX1105 D3: the generator reads `x-vibase-scope.args` into `arg_scopes` / `value_scopes` on the map only, and refuses a drifted document.
const operation = (id: string, scope: unknown, parameters: unknown[] = []) => ({
  operationId: id,
  tags: ['t'],
  parameters,
  responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } },
  'x-vibase-scope': scope,
})
const query = (name: string, schema: unknown = { type: 'string' }) => ({ name, in: 'query', schema })
const documentsOf = (scope: unknown, parameters: unknown[]) => ({
  api: {
    paths: {
      '/api/v1/a': { get: operation('a.list', scope, parameters) },
      '/api/v1/b': { get: operation('b.list', { required: 'b:read' }) },
    },
  },
  meta: { paths: {} },
})
const translate = async () => ''
const profile = {
  header: '',
  operationsName: 'ops',
  mapName: 'Ops',
  eventsName: 'ev',
  eventMapName: 'Ev',
  tableFrom: 'x',
  helpersFrom: 'x',
}
const params = [query('contact_id'), query('sort', { type: 'string', enum: ['id', 'last_contacted_at'] })]
const scope = {
  required: 'a:read',
  args: {
    contact_id: { scopes: ['associations:read', 'contacts:read'] },
    sort: { values: { last_contacted_at: ['interactions:read'] } },
  },
}

describe('DX1105 D3 the generator carries args into the map', () => {
  it('emits arg_scopes and value_scopes on exactly the operations that publish args, and nothing in the runtime table', async () => {
    const documents = documentsOf(scope, params)
    const ops = analyseDocuments(documents)
    const types = await emitTypes(documents, ops, [], profile, translate)
    const block = (id: string) =>
      types.slice(types.indexOf(`'${id}': {`), types.indexOf('\n  }', types.indexOf(`'${id}': {`)))
    expect(block('a.list')).toContain(`    arg_scopes: { 'contact_id': 'associations:read' | 'contacts:read' }\n`)
    expect(block('a.list')).toContain(`    value_scopes: { 'sort': { 'last_contacted_at': 'interactions:read' } }\n`)
    expect(block('b.list')).not.toContain('arg_scopes')
    expect(block('b.list')).not.toContain('value_scopes')
    expect(emitOperations(ops, [], profile)).not.toMatch(/arg_scopes|value_scopes/)
  })

  it('the built-in map carries deals.list contact_id and contacts.list sort values', () => {
    const types = readFileSync(new URL('../generated/types.ts', import.meta.url), 'utf8')
    const block = (id: string) =>
      types.slice(types.indexOf(`'${id}': {`), types.indexOf('\n  }', types.indexOf(`'${id}': {`)))
    expect(block('deals.list')).toMatch(/arg_scopes: \{[^}]*'contact_id': 'associations:read' \| 'contacts:read'/)
    expect(block('contacts.list')).toContain(`'last_contacted_at': 'interactions:read'`)
    expect(block('deals.get')).toContain(`value_scopes: { 'include': { 'associations': 'associations:read' } }`)
    expect(block('tasks.create')).not.toContain('arg_scopes')
  })
})

describe('DX1105 D3 the generator refuses a drifted document', () => {
  it('an args entry for an argument the operation lacks', () => {
    const bad = { ...scope, args: { nope: { scopes: ['x:read'] } } }
    expect(() => analyseDocuments(documentsOf(bad, params))).toThrow(/a\.list.*nope/)
  })
  it('a values key outside the argument enum', () => {
    const bad = { ...scope, args: { sort: { values: { ghost: ['x:read'] } } } }
    expect(() => analyseDocuments(documentsOf(bad, params))).toThrow(/a\.list.*ghost/)
  })
})
