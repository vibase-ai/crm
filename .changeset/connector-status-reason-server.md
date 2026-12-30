---
'@vibase/server-d1': minor
---

A connector's reason for a status change is stored and shown. When a connector sets a connection `reauth_required` or `suspended` with a reason (for example `zernio_key_rejected` or `microsoft_grant_invalid`), `connections.get` and `connections.list` return it as the connection's `last_error_code`, so an owner or agent can see why it needs attention. Setting it `active`, or reconnecting it in the browser, clears the code. A reason must be a code (lower-case letters, digits and underscores, at most 64); the host refuses anything else with `invalid_reason`.
