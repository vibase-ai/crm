// The inbound endpoints an automation names ([[API1087]] D17, [[API1094]]): collected from the files, checked before any write, compared with the live endpoints and, in a run, created or made to match (the code wins).
// The deploy reads and writes endpoints and nothing else of them: it never deletes one, never calls a secret operation and never prints a secret.
import { InstanceRefusal } from '../types.js'
import { entryPath } from './reader.js'
import type { AutomationDeclaration, InboundDeclaration } from './ports.js'
import type { Session } from './session.js'
import { type Endpoint, lacksEndpoints } from './vibase-cli.js'

const SCHEME_FIELDS = [
  'scheme',
  'signature_header',
  'signature_encoding',
  'signature_prefix',
  'event_id_header',
  'event_id_field',
] as const

/** One endpoint name as the folder names it: every declaration of it (with the automation that made it) and every automation that names it at all. */
export interface Named {
  name: string
  declarations: Array<{ declared: InboundDeclaration; automation: string }>
  automations: string[]
}

export interface EndpointPlan {
  name: string
  /** The declaration the files agree on; `null`: the endpoint is only referenced (no file declares it, so nothing is reconciled). */
  declared: InboundDeclaration | null
  action: 'create' | 'update' | 'keep' | 'reference'
  /** The difference, as the plan writes it (`signed true -> false`); empty unless `update`. */
  changes: string[]
  /** The body of the create or the update. */
  body: Record<string, unknown>
}

const isDeclaration = (e: InboundDeclaration) => e.integration !== undefined || e.scheme !== undefined

/** What the declaration says, in the one form two declarations are compared in (1094.4): an integration by name and signed-ness, a generic one by its scheme fields with omitted ones as null. */
function canonical(e: InboundDeclaration): Record<string, unknown> {
  if (e.integration !== undefined) return { integration: e.integration, signed: e.signed ?? true }
  return Object.fromEntries(SCHEME_FIELDS.map((f) => [f, e[f] ?? null]))
}
const same = (a: Record<string, unknown>, b: Record<string, unknown>) => JSON.stringify(a) === JSON.stringify(b)

/** How a declaration reads in a message. */
function declarationText(e: InboundDeclaration): string {
  if (e.integration !== undefined) return `integration ${e.integration}${e.signed === false ? ', unsigned' : ''}`
  return SCHEME_FIELDS.filter((f) => e[f] !== undefined)
    .map((f) => `${f} ${e[f]}`)
    .join(', ')
}

/** Every endpoint name the chosen automations name, with who declares and who references it; sorted by name. */
export function collect(chosen: readonly AutomationDeclaration[]): Named[] {
  const byName = new Map<string, Named>()
  for (const a of chosen)
    for (const e of a.inbound ?? []) {
      const n = byName.get(e.name) ?? { name: e.name, declarations: [], automations: [] }
      if (isDeclaration(e)) n.declarations.push({ declared: e, automation: a.name })
      if (!n.automations.includes(a.name)) n.automations.push(a.name)
      byName.set(e.name, n)
    }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
}

/**
 * D17, before any read of the instance: two declarations of one name must agree (naming both files), and an integration must be one a connector of the folder offers (naming the fix). A reference beside a declaration is fine.
 */
export function checkDeclarations(
  named: readonly Named[],
  folderDir: string,
  integrations: (folderDir: string) => string[],
): void {
  for (const n of named) {
    const first = n.declarations[0]
    if (first === undefined) continue
    const other = n.declarations.find((d) => !same(canonical(d.declared), canonical(first.declared)))
    if (other !== undefined)
      throw new InstanceRefusal(
        `endpoint ${n.name} is declared differently in ${entryPath(folderDir, first.automation)} (${declarationText(first.declared)}) and ${entryPath(folderDir, other.automation)} (${declarationText(other.declared)}): the declarations of one endpoint must agree (declare it in one file and reference it with inbound('${n.name}') in the other)`,
      )
  }
  const wanted = named.filter((n) => n.declarations[0]?.declared.integration !== undefined)
  if (wanted.length === 0) return
  const offered = integrations(folderDir)
  for (const n of wanted) {
    const first = n.declarations[0]!
    const integration = first.declared.integration!
    if (!offered.includes(integration))
      throw new InstanceRefusal(
        `${entryPath(folderDir, first.automation)}: endpoint ${n.name} names the integration ${integration}, which no connector in connectors/ offers: install the connector that provides it (a file in connectors/), or give verify yourself: inbound('${n.name}', { verify: … })`,
      )
  }
}

const show = (v: unknown) => (v === null || v === undefined ? 'none' : String(v))

/** The live endpoint against the declaration: the changes (empty: none) and the body of the update that makes it match. */
function compare(declared: InboundDeclaration, live: Endpoint): { changes: string[]; body: Record<string, unknown> } {
  if (declared.integration !== undefined) {
    const signed = declared.signed ?? true
    const liveSigned = live.scheme !== 'none'
    const changes = [
      ...(live.integration !== declared.integration
        ? [`integration ${show(live.integration)} -> ${declared.integration}`]
        : []),
      ...(liveSigned !== signed ? [`signed ${liveSigned} -> ${signed}`] : []),
    ]
    return { changes, body: { integration: declared.integration, signed } }
  }
  const changes: string[] = []
  if (live.integration !== null) changes.push(`integration ${live.integration} -> none (hand-written)`)
  for (const f of SCHEME_FIELDS) {
    const want = declared[f] ?? null
    if (live[f] !== want) changes.push(`${f} ${show(live[f])} -> ${show(want)}`)
  }
  return { changes, body: Object.fromEntries(SCHEME_FIELDS.map((f) => [f, declared[f] ?? null])) }
}

/** The body of a create: the name and what the declaration gives, nothing it omits. */
function createBody(name: string, declared: InboundDeclaration): Record<string, unknown> {
  const { name: _name, ...rest } = declared
  return { name, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) }
}

const createText = (name: string) =>
  `vibase inbound-endpoints create --name ${name} --scheme <hmac|hmac_timestamped|standard_webhooks|none> …, or declare it: inbound('${name}', { integration: '<name>' }) in an automation file`

/**
 * D17: reads each named endpoint (`live` says how: from the instance, or, for a server that has none yet, nothing) and plans: create a declared one that is missing, update one that differs, keep one that matches. A name no file declares must exist
 * already, or the run is refused. `absent`: the server has no endpoints (1094.5): nothing can exist, so every declaration is created and every reference refused.
 */
export function planEndpoints(s: Session, named: readonly Named[], o: { absent: boolean }): EndpointPlan[] {
  return named.map((n): EndpointPlan => {
    const declared = n.declarations[0]?.declared ?? null
    const live = o.absent ? null : s.vibase.endpointOf(n.name)
    if (declared === null) {
      if (live === null)
        throw new InstanceRefusal(
          `${n.automations.map((a) => entryPath(s.folder.dir, a)).join(', ')}: the endpoint ${n.name} does not exist and no automation declares it: create it with ${createText(n.name)}`,
        )
      return { name: n.name, declared: null, action: 'reference', changes: [], body: {} }
    }
    if (live === null)
      return { name: n.name, declared, action: 'create', changes: [], body: createBody(n.name, declared) }
    const { changes, body } = compare(declared, live)
    return {
      name: n.name,
      declared,
      action: changes.length > 0 ? 'update' : 'keep',
      changes,
      body,
    }
  })
}

/** The refusal of a run that cannot create endpoints because the live server has none (1094.5): `automations deploy` alone. */
export const noEndpointsRefusal = () =>
  new InstanceRefusal(
    `the instance's server has no inbound endpoints yet (it is older than this package): run vibase-server upgrade first, which deploys the server and then creates the endpoints the automations declare; nothing was changed`,
  )

export { lacksEndpoints }

/** The plan's lines for the endpoints a file declares (a referenced one has none). */
export function endpointLines(plans: readonly EndpointPlan[]): string[] {
  return plans
    .filter((p) => p.declared !== null)
    .map((p) => {
      const what = declarationText(p.declared!)
      return {
        create: `endpoint ${p.name}: create (${what}; it does not exist yet, so its URL is printed once it is made)`,
        update: `endpoint ${p.name}: update (${p.changes.join(', ')})`,
        keep: `endpoint ${p.name}: no change`,
        reference: '',
      }[p.action]
    })
}

/** Nothing of the endpoints changes anything. */
export const endpointsIdle = (plans: readonly EndpointPlan[]): boolean =>
  plans.every((p) => p.action === 'keep' || p.action === 'reference')

/** D17, before any automation's subscription: makes each create and update. Returns the lines of the run's `changed:` block: the URL and the commands that show the rest, never a secret. */
export function applyEndpoints(
  s: Session,
  plans: readonly EndpointPlan[],
  step: (name: string, what: string) => void,
): string[] {
  const changed: string[] = []
  for (const p of plans) {
    if (p.action === 'create') {
      step(`endpoint ${p.name}`, 'create the endpoint')
      const made = s.vibase.createEndpoint(p.body)
      const url = made.url ?? `${s.origin}/in/${made.public_id}`
      changed.push(
        `  endpoint ${p.name}: created`,
        `    url: ${url}`,
        `    show it: vibase inbound-endpoints get --name ${p.name}`,
        ...(made.scheme === 'none' ? [] : [`    its secret: vibase inbound-endpoints secret --name ${p.name}`]),
      )
    } else if (p.action === 'update') {
      step(`endpoint ${p.name}`, 'update the endpoint')
      s.vibase.updateEndpoint(p.name, p.body)
      changed.push(`  endpoint ${p.name}: updated (${p.changes.join(', ')})`)
    }
  }
  return changed
}
