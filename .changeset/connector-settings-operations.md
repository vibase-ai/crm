---
'@vibase/server-d1': minor
'@vibase/sdk': minor
'@vibase/cli': patch
---

A connector provider's settings (an API key, a webhook secret) are now read and set through four documented operations on the meta API, `connector_settings.list`, `.get`, `.update` and `.delete` (`GET`, `PATCH` and `DELETE /meta/v1/connector-settings`), also as MCP tools and as `vibase connector-settings` commands. They replace the owner-only routes `GET /connector-settings`, `GET`, `PUT` and `DELETE /connector-settings/<provider>`, which are removed; Gmail's `/connector-settings/gmail` is unchanged. The owner holds the new `connector_settings:write` scope, which cannot be granted to an agent; `connector_settings:read` can, and is in the default grant. `update` is a patch: settings left out are unchanged. `vibase … --data @-` now reads the body from stdin.
