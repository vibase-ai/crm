import { ASSOCIATIONS_READ } from './associations/embed.js'
import { formatScope } from './scopes.js'
import type { PreparedResource } from './storage/definition.js'
import type { Scope } from './scopes.js'

/**
 * [[DX1105]] D1: the scopes an argument adds to an operation's own, as the document publishes them (`x-vibase-scope.args`). An argument whose every use needs
 * `scopes`, or only some of its values do (`values`). Built from the declarations the server checks, never from a second list.
 */
export type ArgScopes = Record<string, { scopes: string[] } | { values: Record<string, string[]> }>

const format = (scopes: readonly Scope[]): string[] => [...new Set(scopes.map(formatScope))].sort()

/** What filtering by `name` needs: the custom filter's `requires` (`checkFilterScopes`) and, for a content field, the scope that reveals it (`checkContentScope`). */
function filterScopes(def: PreparedResource<any, any>, name: string): string[] {
  const content = def.content?.fields.includes(name) ? [def.content.requires] : []
  return format([...(def.customFilters?.[name]?.requires ?? []), ...content])
}

/** What sorting by `value` needs: the derived field's `requires` and, for a content field, its scope (`listOperation`). */
function sortScopes(def: PreparedResource<any, any>, value: string): string[] {
  const content = def.content?.fields.includes(value) ? [def.content.requires] : []
  return format([...(def.derived?.[value]?.requires ?? []), ...content])
}

const absent = (args: ArgScopes): ArgScopes | undefined => (Object.keys(args).length > 0 ? args : undefined)

/** The argument scopes of a `list` (`withSort`) or an `aggregate`: its filter parameters and, for a list, the values of `sort`. */
export function listArgScopes(
  def: PreparedResource<any, any>,
  filterNames: readonly string[],
  withSort: boolean,
): ArgScopes | undefined {
  const args: ArgScopes = {}
  for (const name of filterNames) {
    const scopes = filterScopes(def, name)
    if (scopes.length > 0) args[name] = { scopes }
  }
  if (withSort) {
    const values: Record<string, string[]> = {}
    for (const value of def.sorts ?? []) {
      const scopes = sortScopes(def, value)
      if (scopes.length > 0) values[value] = scopes
    }
    if (Object.keys(values).length > 0) args.sort = { values }
  }
  return absent(args)
}

/** The argument scopes of an associable record's `get`: `include=associations`. */
export function getArgScopes(def: PreparedResource<any, any>): ArgScopes | undefined {
  return def.associable ? { include: { values: { associations: format([ASSOCIATIONS_READ]) } } } : undefined
}
