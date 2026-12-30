---
'@vibase/server-d1': minor
---

A connector's sync state is visible. A connector records a sync's outcome through the host, and `connections.get` and `connections.list` return it as `last_synced_at` and `last_error_code` for its connections, so an owner or agent can tell whether a number's history has arrived and, if not, why. The Connected accounts page shows the same sync line on a connector's row that it shows on a Gmail row ("Not synced yet", "Last synced <time>", the failure in words), never "Syncing…". The Zernio connector records when its history import finishes, when it waits on a Zernio outage and when it gives up after 7 days, and its hourly sweep refreshes `last_synced_at` once the import is in; each import instance end logs one line with counts.
