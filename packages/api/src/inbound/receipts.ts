import { codecs, defineOperation, readMaybe, selectColumns, step, unit, type PreparedOperation } from '@vibase/storage'
import { ApiError } from '../errors.js'
import { eventStatement } from '../outbox.js'
import { inboundWebhooks, type InboundWebhookRecord } from '../resources/inbound-webhooks.js'
import { afterOf, receipt, resultStep, toRecord } from '../storage/crud.js'
import type { PreparedEnv } from '../storage/definition.js'
import { canonicalId } from '../storage/prepare.js'

export { receiptBodyKey, receiptHeadersKey, receiptKeys, receiptStorageKey } from './receipt-keys.js'

/** What the ingress knows of one delivery once it has stored the two objects under `storageKey` (D10: R2 before the row). */
export type ReceiptInput = {
  /** The receipt's id, chosen before the objects are written (their prefix names it). */
  id: string
  endpointId: string
  /** True when the delivery passed a signature check; false under scheme `none` (D11, 1087.107). */
  verified: boolean
  /** The provider's event id from the endpoint's header or body field, or null: without one there is no dedupe at the door. */
  providerEventId: string | null
  contentType: string
  sizeBytes: number
  storageKey: string
}
/** A duplicate wrote nothing; otherwise the receipt as stored. */
export type ReceiptOutcome = { duplicate: false; receipt: InboundWebhookRecord } | { duplicate: true }

/**
 * The receipt write program ([[API1087]] D10, D12; invariant 5): the only creator of an `inbound_webhooks` row. One unit inserts the row with `ON CONFLICT DO NOTHING` on the partial unique index of
 * `(endpoint_id, provider_event_id)` (invariant 3: a lost race inserts nothing and raises nothing) and emits `inbound_webhook.received`, which is gated on that insert having applied, so a duplicate
 * writes neither a row nor an event and the program answers `{ duplicate: true }`. The row and the event are attributed to the endpoint's managed agent (D4), whatever the caller's own actor, and the endpoint's
 * NAME is read from the live endpoint in the plan, never taken from the caller. An unknown or deleted endpoint is `404`. No operation reaches this program: the ingress (`ingress.ts`, [[API1096]]) calls it, after it has put the two objects.
 */
export function recordReceiptOperation(env: PreparedEnv, input: ReceiptInput): PreparedOperation<ReceiptOutcome> {
  const id = canonicalId(inboundWebhooks, input.id)
  const endpointId = canonicalId(inboundWebhooks, input.endpointId)
  const eventId = env.newId()
  const at = codecs.timestamp.write(env.now)
  return defineOperation<ReceiptOutcome>({
    name: 'inbound_webhooks.record',
    mutates: true,
    reads: (qc) => ({
      endpoint: readMaybe(
        selectColumns(qc, 'inbound_endpoints', ['id', 'name'])
          .where('id', '=', endpointId)
          .where('deleted_at', 'is', null),
      ),
    }),
    build: (found, qc) => {
      const endpoint = found.maybe('endpoint')
      if (!endpoint) throw new ApiError(404, 'not_found', 'inbound endpoint not found')
      const insert = qc.db
        .insertInto('inbound_webhooks')
        .values({
          id,
          endpoint_id: endpointId,
          endpoint: String(endpoint.name),
          verified: input.verified,
          provider_event_id: input.providerEventId,
          content_type: input.contentType,
          size_bytes: input.sizeBytes,
          received_at: at,
          body_deleted_at: null,
          message_id: null,
          storage_key: input.storageKey,
          created_by: endpointId,
          created_at: at,
          updated_at: at,
        })
        // The partial unique index of D10: a retry of the same provider event inserts no row and the event below is not written (invariant 3).
        .onConflict((oc) =>
          oc.columns(['endpoint_id', 'provider_event_id']).where('provider_event_id', 'is not', null).doNothing(),
        )
      return unit({
        steps: [
          step(insert, 'first-mutation'),
          step(
            eventStatement(qc, {
              id: eventId,
              at,
              actorId: endpointId,
              type: 'inbound_webhook.received',
              resourceType: inboundWebhooks.eventName,
              resourceId: id,
              before: null,
              after: afterOf(inboundWebhooks),
            }),
            'first-event',
          ),
          resultStep(inboundWebhooks, qc, env, id, eventId),
        ],
        events: [receipt(inboundWebhooks, eventId, 'received', id)],
        decode: (rows) =>
          rows.length === 0
            ? { duplicate: true }
            : { duplicate: false, receipt: toRecord(inboundWebhooks, rows[0]!) as InboundWebhookRecord },
      })
    },
  })
}
