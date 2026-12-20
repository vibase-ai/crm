-- [[API1091]] D10, D11, D12: the receipt of a provider's delivery on an inbound endpoint. One row per accepted delivery, written only by the receipt program the ingress calls (`inbound_webhook.received` in the same unit); the body bytes and
-- the request headers are two R2 objects under `storage_key` (invariant 6), never columns. `endpoint` is the endpoint's name at receipt time, the text an automation filters on, so it is kept when the endpoint is deleted and its name taken again.
-- `message_id` is the message a capture made of the receipt (D20, set once by the capture cycle); `body_deleted_at` marks the explicit deletion of both objects (D14), after which the row stays.
-- A provider's event id is unique per endpoint where it exists (D10): the partial index is what `ON CONFLICT DO NOTHING` meets. A receipt is never deleted automatically (ruling 1087.51), so there is no `deleted_at`.

CREATE TABLE inbound_webhooks (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT inbound_webhooks_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  endpoint_id TEXT NOT NULL,
  endpoint TEXT NOT NULL CONSTRAINT inbound_webhooks_endpoint_length CHECK (length(endpoint) BETWEEN 1 AND 40),
  verified INTEGER NOT NULL CONSTRAINT inbound_webhooks_verified CHECK (verified IN (0, 1)),
  provider_event_id TEXT CONSTRAINT inbound_webhooks_provider_event_id_length CHECK (provider_event_id IS NULL OR (length(provider_event_id) BETWEEN 1 AND 255)),
  content_type TEXT NOT NULL CONSTRAINT inbound_webhooks_content_type_length CHECK (length(content_type) BETWEEN 1 AND 255),
  size_bytes INTEGER NOT NULL CONSTRAINT inbound_webhooks_size_bytes CHECK (size_bytes >= 0),
  received_at TEXT NOT NULL CONSTRAINT inbound_webhooks_received_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', received_at) = received_at, 0)),
  body_deleted_at TEXT CONSTRAINT inbound_webhooks_body_deleted_at_timestamp CHECK (body_deleted_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', body_deleted_at) = body_deleted_at, 0))),
  message_id TEXT,
  storage_key TEXT NOT NULL CONSTRAINT inbound_webhooks_storage_key_length CHECK (length(storage_key) BETWEEN 1 AND 500),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT inbound_webhooks_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  updated_at TEXT NOT NULL CONSTRAINT inbound_webhooks_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  CONSTRAINT inbound_webhooks_endpoint_fk FOREIGN KEY (endpoint_id) REFERENCES inbound_endpoints (id),
  CONSTRAINT inbound_webhooks_message_fk FOREIGN KEY (message_id) REFERENCES messages (id)
) STRICT;

-- D10: one receipt per (endpoint, provider event id); receipts with no event id are never deduplicated here.
CREATE UNIQUE INDEX idx_inbound_webhooks_dedupe ON inbound_webhooks (endpoint_id, provider_event_id) WHERE provider_event_id IS NOT NULL;

-- `list`'s filters (`endpoint`, `received_at`, `provider_event_id`, `message_id`) and the keyset paging by `received_at`, each as (column, id) so an equality or a range is searched through an index.
CREATE INDEX idx_inbound_webhooks_endpoint ON inbound_webhooks (endpoint, id);

CREATE INDEX idx_inbound_webhooks_received_at ON inbound_webhooks (received_at, id);

CREATE INDEX idx_inbound_webhooks_provider_event_id ON inbound_webhooks (provider_event_id, id);

CREATE INDEX idx_inbound_webhooks_message_id ON inbound_webhooks (message_id, id);

-- The foreign key to the endpoint, searched by an endpoint's id.
CREATE INDEX idx_inbound_webhooks_endpoint_id ON inbound_webhooks (endpoint_id, id);
