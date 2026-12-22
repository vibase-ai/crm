import { ADDRESS_KINDS, CONTACT_CREATIONS, CONTRACT_VERSION, INTEGRATION_NAME_PATTERN } from './types.js'
import type {
  ConnectableConfig,
  ConnectableDeclaration,
  InboundMap,
  PresetConfig,
  PresetDeclaration,
  ProviderConfig,
  ProviderDeclaration,
} from './types.js'

/** D4: a provider's declaration (its settings and its ingress); the connectors of one provider share this one object. */
export function defineProvider(config: ProviderConfig): ProviderDeclaration {
  return Object.freeze({ ...config, kind: 'vibase.provider', version: CONTRACT_VERSION })
}

/**
 * D4, D33: one connector's declaration. `provider` is the provider declaration object itself, kept by reference. A declaration has `connect` (with `channels` and `capabilities`) or `inbound`, or both: a type error at the call site
 * for neither, and a throw here for a declaration that got past the types. Each `inbound` key is an integration name (`INTEGRATION_NAME_PATTERN`).
 */
export function defineConnector<I extends InboundMap<I> = Record<never, never>>(
  config: Omit<ConnectableConfig, 'inbound'> & { inbound?: I },
): ConnectableDeclaration
export function defineConnector<I extends InboundMap<I>>(
  config: Omit<PresetConfig, 'inbound'> & { inbound: I },
): PresetDeclaration
export function defineConnector(config: ConnectableConfig | PresetConfig): ConnectableDeclaration | PresetDeclaration {
  // Read as one loose shape: the checks below are the run-time half of the type's union, for a declaration that got past it.
  const c = config as {
    id: string
    channels?: unknown
    capabilities?: unknown
    connect?: unknown
    address_kind?: unknown
    contact_creation?: unknown
    inbound?: object
  }
  const connectable = c.connect !== undefined
  if (!connectable && c.inbound === undefined)
    throw new Error(`connector ${c.id}: declare connect (with channels and capabilities) or inbound`)
  if (connectable && (c.channels === undefined || c.capabilities === undefined))
    throw new Error(`connector ${c.id}: connect needs channels and capabilities`)
  if (!connectable && (c.channels !== undefined || c.capabilities !== undefined))
    throw new Error(`connector ${c.id}: channels and capabilities need connect`)
  // [[CHN213]] D5, D6: a declared address kind or contact policy outside the lists is a throw here, for a declaration that got past the types.
  if (c.address_kind !== undefined && !(ADDRESS_KINDS as readonly unknown[]).includes(c.address_kind))
    throw new Error(`connector ${c.id}: address_kind is one of ${ADDRESS_KINDS.join(', ')}`)
  if (c.contact_creation !== undefined && !(CONTACT_CREATIONS as readonly unknown[]).includes(c.contact_creation))
    throw new Error(`connector ${c.id}: contact_creation is one of ${CONTACT_CREATIONS.join(', ')}`)
  for (const name of Object.keys(c.inbound ?? {}))
    if (!INTEGRATION_NAME_PATTERN.test(name))
      throw new Error(
        `connector ${c.id}: inbound key ${name} is not an integration name (a lower-case letter, then lower-case letters, digits and hyphens, at most 40)`,
      )
  return Object.freeze({ ...config, kind: 'vibase.connector', version: CONTRACT_VERSION }) as
    | ConnectableDeclaration
    | PresetDeclaration
}
