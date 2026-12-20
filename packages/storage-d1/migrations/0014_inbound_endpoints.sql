-- [[API1090]] D3, D4, D35: the inbound endpoints a server-to-server sender (a provider's webhook) posts to. An endpoint is tenant-visible configuration, as a form is: a named row with a minted `public_id` (`inb_` and
-- 26 base32 characters, the `frm_` alphabet), a verification scheme and its fields, and a keyless agent principal that shares its id (`agent_id = id`, written with the endpoint, [[CHN420]] D4). Every column D3 and D35 name
-- is here, so the later cycles (the ingress, the integration presets, the URL rotation) add no CRM migration: `integration` (the connector preset an endpoint was made from, D33), and `previous_public_id` with
-- `previous_public_id_until` (the URL kept for 24 hours after a rotation, D35). Nothing receives on an endpoint yet. Soft deleted; a deleted endpoint's name may be taken again, its public id never is.

CREATE TABLE inbound_endpoints (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT inbound_endpoints_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  name TEXT NOT NULL CONSTRAINT inbound_endpoints_name_shape CHECK (length(name) BETWEEN 1 AND 40 AND name NOT GLOB '*[^a-z0-9-]*' AND substr(name, 1, 1) GLOB '[a-z]'),
  public_id TEXT NOT NULL UNIQUE CONSTRAINT inbound_endpoints_public_id_shape CHECK (length(public_id) = 30 AND substr(public_id, 1, 4) = 'inb_' AND substr(public_id, 5) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'),
  scheme TEXT NOT NULL CONSTRAINT inbound_endpoints_scheme CHECK (scheme IN ('hmac', 'hmac_timestamped', 'standard_webhooks', 'none', 'integration')),
  signature_header TEXT CONSTRAINT inbound_endpoints_signature_header_length CHECK (signature_header IS NULL OR (length(signature_header) BETWEEN 1 AND 100)),
  signature_encoding TEXT CONSTRAINT inbound_endpoints_signature_encoding CHECK (signature_encoding IS NULL OR signature_encoding IN ('hex', 'base64')),
  signature_prefix TEXT CONSTRAINT inbound_endpoints_signature_prefix_length CHECK (signature_prefix IS NULL OR (length(signature_prefix) BETWEEN 1 AND 100)),
  event_id_header TEXT CONSTRAINT inbound_endpoints_event_id_header_length CHECK (event_id_header IS NULL OR (length(event_id_header) BETWEEN 1 AND 100)),
  event_id_field TEXT CONSTRAINT inbound_endpoints_event_id_field_length CHECK (event_id_field IS NULL OR (length(event_id_field) BETWEEN 1 AND 200)),
  agent_id TEXT NOT NULL,
  integration TEXT CONSTRAINT inbound_endpoints_integration_length CHECK (integration IS NULL OR (length(integration) BETWEEN 1 AND 40)),
  previous_public_id TEXT CONSTRAINT inbound_endpoints_previous_public_id_shape CHECK (previous_public_id IS NULL OR (length(previous_public_id) = 30 AND substr(previous_public_id, 1, 4) = 'inb_' AND substr(previous_public_id, 5) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*')),
  previous_public_id_until TEXT CONSTRAINT inbound_endpoints_previous_public_id_until_timestamp CHECK (previous_public_id_until IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', previous_public_id_until) = previous_public_id_until, 0))),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT inbound_endpoints_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  updated_at TEXT NOT NULL CONSTRAINT inbound_endpoints_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  deleted_at TEXT CONSTRAINT inbound_endpoints_deleted_at_timestamp CHECK (deleted_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at) = deleted_at, 0))),
  CONSTRAINT inbound_endpoints_agent_fk FOREIGN KEY (agent_id) REFERENCES agents (id),
  CONSTRAINT inbound_endpoints_previous_public_id_pair CHECK ((previous_public_id IS NULL) = (previous_public_id_until IS NULL))
) STRICT;

-- A name names one live endpoint, ignoring ASCII case (the pattern is lower case; a direct write is held to the same fold).
CREATE UNIQUE INDEX idx_inbound_endpoints_live_name ON inbound_endpoints (name COLLATE NOCASE) WHERE deleted_at IS NULL;

-- A rotated URL is never handed out again: a previous public id is unique too.
CREATE UNIQUE INDEX idx_inbound_endpoints_previous_public_id ON inbound_endpoints (previous_public_id) WHERE previous_public_id IS NOT NULL;

CREATE UNIQUE INDEX idx_inbound_endpoints_agent ON inbound_endpoints (agent_id);
