import { ADDRESS_KINDS, CONTACT_CREATIONS, CONTRACT_VERSION, INTEGRATION_NAME_PATTERN } from './types.js'
import type {
  ConnectableBase,
  ConnectableConfig,
  ConnectableDeclaration,
  DirectConnect,
  DirectDeclaration,
  OAuthConnect,
  OAuthDeclaration,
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
 * D4, D33: one connector's declaration. `provider` is the provider declaration object itself, kept by reference. A declaration has `connect`, or `authorize` with `complete` ([[CHN211]] D3), (with `channels` and `capabilities`), or `inbound`,
 * or both: a type error at the call site for neither, and a throw here for a declaration that got past the types. Each `inbound` key is an integration name (`INTEGRATION_NAME_PATTERN`).
 */
export function defineConnector<I extends InboundMap<I> = Record<never, never>>(
  config: Omit<ConnectableBase & DirectConnect, 'inbound'> & { inbound?: I },
): DirectDeclaration
export function defineConnector<I extends InboundMap<I> = Record<never, never>>(
  config: Omit<ConnectableBase & OAuthConnect, 'inbound'> & { inbound?: I },
): OAuthDeclaration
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
    authorize?: unknown
    complete?: unknown
    address_kind?: unknown
    contact_creation?: unknown
    sync?: unknown
    inbound?: object
  }
  // [[CHN211]] D3: `authorize` and `complete` are a pair.
  if (c.authorize !== undefined && c.complete === undefined)
    throw new Error(`connector ${c.id}: authorize needs complete (the handler that finishes the connect)`)
  if (c.complete !== undefined && c.authorize === undefined)
    throw new Error(`connector ${c.id}: complete needs authorize (the handler that starts the connect)`)
  const connectable = c.connect !== undefined || c.authorize !== undefined
  if (!connectable && c.inbound === undefined)
    throw new Error(
      `connector ${c.id}: declare connect (with channels and capabilities) or inbound (or authorize with complete instead of connect)`,
    )
  if (connectable && (c.channels === undefined || c.capabilities === undefined))
    throw new Error(
      `connector ${c.id}: ${c.connect !== undefined ? 'connect' : 'authorize'} needs channels and capabilities`,
    )
  if (!connectable && (c.channels !== undefined || c.capabilities !== undefined))
    throw new Error(`connector ${c.id}: channels and capabilities need connect (or authorize with complete)`)
  // [[CHN213]] D5, D6: a declared address kind or contact policy outside the lists is a throw here, for a declaration that got past the types.
  if (c.address_kind !== undefined && !(ADDRESS_KINDS as readonly unknown[]).includes(c.address_kind))
    throw new Error(`connector ${c.id}: address_kind is one of ${ADDRESS_KINDS.join(', ')}`)
  if (c.contact_creation !== undefined && !(CONTACT_CREATIONS as readonly unknown[]).includes(c.contact_creation))
    throw new Error(`connector ${c.id}: contact_creation is one of ${CONTACT_CREATIONS.join(', ')}`)
  // [[CHN1178]] D3: a declared `sync` is a function, for a declaration that got past the types.
  if (c.sync !== undefined && typeof c.sync !== 'function')
    throw new Error(`connector ${c.id}: sync is a function (the handler that starts a sync on request)`)
  for (const name of Object.keys(c.inbound ?? {}))
    if (!INTEGRATION_NAME_PATTERN.test(name))
      throw new Error(
        `connector ${c.id}: inbound key ${name} is not an integration name (a lower-case letter, then lower-case letters, digits and hyphens, at most 40)`,
      )
  return Object.freeze({ ...config, kind: 'vibase.connector', version: CONTRACT_VERSION }) as
    | ConnectableDeclaration
    | PresetDeclaration
}
