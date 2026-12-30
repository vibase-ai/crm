---
'@vibase/connector-zernio-dms': minor
---

The backfill and the sweep record their ends through `host.recordSync`: `ok` when the history import is done (and the sweep's `ok` only after that), `zernio_unreachable` when Zernio does not answer, `zernio_history_incomplete` when the import gives up after 7 days. Each backfill instance end logs one line with the connection id and counts.
