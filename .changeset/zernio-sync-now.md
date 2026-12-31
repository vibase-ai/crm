---
'@vibase/connector-zernio-dms': minor
---

Declares `sync`: Sync now on a Zernio connection starts a `sweep` of the last 48 hours at once, with an id of its own minute (never the hourly sweep's).
