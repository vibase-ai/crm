---
'@vibase/connector-zernio-dms': minor
---

Zernio history, an hourly sweep and account health. Connecting a number starts a `backfill` Workflow that copies every WhatsApp conversation Zernio holds, oldest message first, one step per page, waiting when Zernio answers `429` and continuing in a new instance before Cloudflare's step cap. An hourly `sweep` Workflow per connection re-reads the conversations changed in the last 48 hours (capture dedupes the overlap) after reading the account: an account that needs reconnection, or a Zernio `401`, sets the connection `reauth_required` (also from a live delivery's attachment fetch or read-back, and from `send`), and a healthy account restores `active`. A backfill that meets a broken account waits an hour at a time and ends after seven days. Needs `@vibase/connector` with `HostConnection.status`.
