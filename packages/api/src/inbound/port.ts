// The narrow port the inbound endpoint secret operations, and the ingress that will verify with them ([[API1091]]), reach the control plane through ([[API1095]] D5, [[CORE259]] D5), as `webhooks/port.ts` does, with its own types: nothing in this package imports
// the control plane's store. Composition builds it over the store's inbound secret methods. A write is one control batch: the sealed secret row and its `control_audit` row. Timestamps are ISO-8601 text.

export type InboundSecretAction =
  | 'inbound_endpoint.secret_generated'
  | 'inbound_endpoint.secret_rotated'
  | 'inbound_endpoint.secret_set'

/** A stored secret: the sealed text ([[CHN5]] D4's format), the `CREDENTIALS_KEY` version it was sealed under and when it was written. */
export interface StoredInboundSecret {
  sealed: string
  keyVersion: number
  createdAt: string
}

export interface InboundSecretsPort {
  /** Appends the secret and writes its audit row, in one batch. Throws when the control plane refuses; neither row is then written. */
  write(a: {
    endpointId: string
    secretId: string
    auditId: string
    actorId: string
    sealed: string
    keyVersion: number
    action: InboundSecretAction
    now: string
  }): Promise<void>
  /** The newest secret of an endpoint, `null` when it has none. */
  newest(a: { endpointId: string }): Promise<StoredInboundSecret | null>
  /** `secret_set_at` of a page of endpoints in ONE read: the newest `created_at` of each, absent from the answer for an endpoint with no secret. */
  setAt(a: { endpointIds: string[] }): Promise<Record<string, string>>
  /** The secrets that verify a request at `now`: the newest first, then the one before it while `now` is under 24 hours past the newest's `created_at`; empty with none. Dormant here; the ingress ([[API1091]]) reads it. */
  verification(a: { endpointId: string; now: string }): Promise<StoredInboundSecret[]>
}
