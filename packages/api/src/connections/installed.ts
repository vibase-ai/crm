// [[CHN1069]] D12, D20 (1069.2, 1069.3): what core needs of an installed connector. The kit's `ConnectorDeclaration` satisfies it structurally; core reads `connect` as an untyped
// handler and parses its answer at runtime (CHN1070 types the handler signatures once the deploy side has merged), so this module imports nothing from `@vibase/connector`.
export interface InstalledConnector {
  readonly id: string
  readonly provider: {
    readonly id: string
    /** CHN1070 D18: present when the provider receives webhooks on `/connectors/<provider>/*`; answers `{ events }` or `{ refused }`, parsed at runtime. */
    readonly ingress?: (...args: never[]) => unknown
    /** [[CHN1125]] D12: the provider's settings (the kit's `SettingDefinition`s), which the owner sets through the `connector_settings.*` operations ([[API1146]]). */
    readonly settings?: readonly {
      readonly name: string
      readonly secret?: boolean | undefined
      readonly required?: boolean | undefined
      readonly check?: ((value: string) => string | undefined) | undefined
    }[]
  }
  /** Absent on a connector that only contributes inbound presets ([[API1093]] D33): it has no connection, so no channel, capability or `connect`. Every consumer tolerates the absence. */
  readonly channels?: readonly string[] | undefined
  readonly capabilities?: readonly string[] | undefined
  /** [[CHN213]] D5: the kind of address a connection of this connector has; `email` when undeclared. */
  readonly address_kind?: 'email' | 'phone' | undefined
  /** [[CHN213]] D6: the default `contact_creation` of this connector's connections; `sent` when undeclared. */
  readonly contact_creation?: 'none' | 'sent' | 'sent_and_received' | undefined
  /** Called as `connect({ address, capabilities })`; its answer is parsed by `connections.create`. Absent: the connector is not connectable (`400 connector_not_connectable`). */
  readonly connect?: ((...args: never[]) => unknown) | undefined
  /** [[CHN211]] D3: called as `authorize({ redirect_uri, state, code_challenge, capabilities }, host)` by `connections.authorize` to build the provider's consent URL; its answer is parsed at runtime. Present with `complete` on a connector that connects through the browser. */
  readonly authorize?: ((...args: never[]) => unknown) | undefined
  /** [[CHN211]] D3: called as `complete({ code, redirect_uri, code_verifier, capabilities }, host)` by core's connector callback; its answer is parsed at runtime. */
  readonly complete?: ((...args: never[]) => unknown) | undefined
  /** [[API1093]] D33: the integrations the connector contributes to inbound endpoints, by name, parsed at runtime by `inbound/presets.ts` (the kit's `InboundPreset`). */
  readonly inbound?: unknown
  /** Present when the connector declares `inject` (D19): `schema.get` lists `email` under `injects`; called as `inject(input, host)` by `messages.inject`. */
  readonly inject?: unknown
  /** [[CHN1101]] D6: present when the connector declares `injectCalendarEvent`: `schema.get` lists `calendar` under `injects`; called as `injectCalendarEvent(input, host)` by `calendar_events.inject`. */
  readonly injectCalendarEvent?: unknown
  /** CHN1070 D18: which of the provider's events this connector claims (the kit's `Claim`); routed by the composition's `route`. */
  readonly receives?: unknown
  /** CHN1070 D18: called as `handle(event, host)` with the host bound to this connector. */
  readonly handle?: (...args: never[]) => unknown
  /** CHN1071 D21: called as `send({ connection_id, post, client_ref }, host)`; its answer is the rail's `DispatchOutcome`, parsed at runtime. */
  readonly send?: (...args: never[]) => unknown
  /** CHN1071 D21: called as `reconcile({ connection_id, post, client_ref }, host)` after an `unknown` outcome; the rail's `ReconcileOutcome`. */
  readonly reconcile?: (...args: never[]) => unknown
  /** [[CHN1124]] D8: called as `connected(connection, host)` once, after the unit that connected one of this connector's connections has committed. */
  readonly connected?: (...args: never[]) => unknown
  /** [[CHN1178]] D3: called as `sync({ id, account_id, capabilities }, host)` by `connections.sync` after the request is recorded; it only dispatches (starts the connector's own Workflow) and returns. Absent: the connector's connections answer `409 connection_not_syncable`. */
  readonly sync?: ((...args: never[]) => unknown) | undefined
  /** CHN1071 D22: called as `disconnected(connection, host)` once, after the unit that disconnected one of this connector's connections has committed. */
  readonly disconnected?: (...args: never[]) => unknown
  /** CHN1072 D9: the Workflow classes the connector brings, by key; the host answers a key it holds, and core wraps each class into the Worker's exports. */
  readonly workflows?: Readonly<Record<string, unknown>>
  /** CHN1072 D9 (1072.4): the connector's schedule; `run` is called as `run(host)` by core's per-minute tick when the scheduled minute divides by `every_minutes`. */
  readonly tick?: { readonly every_minutes: number; readonly run: (...args: never[]) => unknown }
}

/** [[CHN213]] D5: the kind of address of a connector's connections. A declaration built by hand, past the kit's `defineConnector`, with a value outside the two kinds reads as the default. */
export const addressKindOf = (c: InstalledConnector): 'email' | 'phone' =>
  c.address_kind === 'phone' ? 'phone' : 'email'

/** [[CHN213]] D6: the default `contact_creation` of a connector's connections; `sent` unless it declares one of the three. */
export const contactCreationOf = (c: InstalledConnector): 'none' | 'sent' | 'sent_and_received' =>
  c.contact_creation === 'none' || c.contact_creation === 'sent_and_received' ? c.contact_creation : 'sent'

/** [[CHN211]] D3: how the connector's connections are made: `oauth` when it declares `authorize` (the person consents in a browser), `direct` otherwise. */
export const connectKindOf = (c: InstalledConnector): 'direct' | 'oauth' =>
  typeof c.authorize === 'function' ? 'oauth' : 'direct'
