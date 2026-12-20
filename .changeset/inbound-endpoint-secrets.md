---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A signed inbound endpoint (`hmac`, `hmac_timestamped`, `standard_webhooks`) now has a signing secret. Creating one generates it (sealed under `CREDENTIALS_KEY`, never returned by `create`), and the record answers `secret_set_at` (null for a `none` endpoint). `inbound_endpoints.secret` reads it, `rotate_secret` generates a new one and keeps the old one verifying for 24 hours, and `set_secret` stores the value your provider gave (the CLI reads it from stdin only: `printf %s "$SECRET" | vibase inbound-endpoints set-secret --name github`). `inbound_endpoints.rotate_url` gives an endpoint a new public id and keeps the old URL for 24 hours (`previous_public_id`). The deploy agent now holds `inbound_endpoints:read` and `inbound_endpoints:write`. Control migration `0003_inbound_endpoint_secrets` adds the `inbound_endpoint_secrets` table; run `vibase-server upgrade` to apply it. Signing needs `CREDENTIALS_KEY`: without it creating a signed endpoint is refused (501), and an endpoint of scheme `none` still works.
