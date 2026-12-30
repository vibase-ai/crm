---
'@vibase/connector': minor
---

`host.recordSync(connectionId, outcome)` joins the kit, additive in contract 1. A connector reports a sync with `{ ok: true }` or `{ ok: false, code }`; core shows it as the connection's `last_synced_at` and `last_error_code`. `ok` sets the success time and clears the error; a failure sets the code (a lower-case letter, then lower-case letters, digits and underscores, at most 64, else `invalid_reason`) and keeps the last success. The fake host records each call in `recorded.syncs` and refuses what core's host refuses. The new `SyncOutcome` type is exported.
