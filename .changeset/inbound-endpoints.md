---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Inbound endpoints: a new resource, `inbound_endpoints` (migration `0014`), the named addresses a provider's webhook will post to. `list`, `get` (`inbound_endpoints:read`), `create`, `update` and `delete` (`inbound_endpoints:write`) are on REST, MCP and the CLI; both scopes can be granted to an agent and are not member scopes. An endpoint has a name (unique among live endpoints), a minted `inb_` public id, a verification scheme (`hmac`, `hmac_timestamped`, `standard_webhooks` or `none`) with its signature fields, and where the provider puts its event id. `get`, `update` and `delete` take the endpoint's `id` or its `name` (exactly one) as a query selector, on `/meta/v1/inbound-endpoints/one`. Each endpoint is created with its own keyless agent, disabled with it, which `agents.update`, `api_keys.create` and `invitations.create` refuse with `409 endpoint_principal`. Nothing receives on an endpoint yet.
