-- [[API1095]] D5 (1095.2): the signing secrets of the inbound endpoints, modelled on `webhook_secrets`. A row is one sealed secret ([[CHN5]] D4's format, under `CREDENTIALS_KEY`, with the key version it was sealed under); rows are never
-- updated, so a rotation or a replacement is a new row and the newest signs, with the one before it kept for 24 hours. `endpoint_id` names the endpoint, which lives in the CRM database: there is no foreign key across the two databases.

CREATE TABLE inbound_endpoint_secrets (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT inbound_endpoint_secrets_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  endpoint_id TEXT NOT NULL
    CONSTRAINT inbound_endpoint_secrets_endpoint_id_uuid CHECK (length(endpoint_id) = 36 AND endpoint_id NOT GLOB '*[^0-9a-f-]*' AND substr(endpoint_id, 9, 1) = '-' AND substr(endpoint_id, 14, 1) = '-' AND substr(endpoint_id, 19, 1) = '-' AND substr(endpoint_id, 24, 1) = '-'),
  sealed TEXT NOT NULL CONSTRAINT inbound_endpoint_secrets_sealed CHECK (length(sealed) > 0),
  key_version INTEGER NOT NULL CONSTRAINT inbound_endpoint_secrets_key_version CHECK (key_version >= 1),
  created_by TEXT NOT NULL
    CONSTRAINT inbound_endpoint_secrets_created_by_uuid CHECK (length(created_by) = 36 AND created_by NOT GLOB '*[^0-9a-f-]*' AND substr(created_by, 9, 1) = '-' AND substr(created_by, 14, 1) = '-' AND substr(created_by, 19, 1) = '-' AND substr(created_by, 24, 1) = '-'),
  created_at TEXT NOT NULL CONSTRAINT inbound_endpoint_secrets_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0))
) STRICT;

CREATE INDEX idx_inbound_endpoint_secrets_endpoint ON inbound_endpoint_secrets (endpoint_id, created_at, id);

CREATE TRIGGER inbound_endpoint_secrets_append_only BEFORE UPDATE ON inbound_endpoint_secrets
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
