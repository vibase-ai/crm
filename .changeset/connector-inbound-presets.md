---
'@vibase/connector': minor
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A connector can contribute inbound presets. `defineConnector` takes `inbound`, one preset per integration name (a lower-case name, at most 40 characters): `verify` (a built-in scheme as data, or an async callback given the raw body, the request headers and the endpoint's secrets, run under a one-second budget), `event_id`, `unsigned` and `normalize`. A connector that only contributes presets declares no `channels`, `capabilities` or `connect`; `connections create` answers `400 connector_not_connectable` for it. The kit exports `hmac` (SHA-256 and SHA-1, hex or base64), `timingSafeEqual`, the base64 and hex helpers and the `FormAnswer` type.

`inbound-endpoints create` and `update` take `integration` (and `signed: false` where the preset allows an unsigned endpoint) in place of the scheme fields; an unknown name is `400 integration_unknown`. The `/in/<public_id>` door runs a callback preset's check and answers `503 integration_unavailable` when its connector is not installed. `inbound-webhooks capture` derives `form`, `submitter` and `answers` from the stored body through the integration's normalizer when you leave them out (`409 integration_not_installed`, `410 body_deleted`, `422 normalize_failed`; `truncated: true` when the answers were cut to the limits). `schema get` lists each connector's integrations.
