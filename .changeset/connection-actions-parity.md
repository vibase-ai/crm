---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Every connection has Gmail's actions. `connections.sync` now works on a connector connection whose connector declares `sync` (Outlook and Zernio do): `202`, `409 connection_not_syncable` for one that does not, `503 sync_unavailable` when its run could not start; the Gmail `501` check applies to a Google connection only. `syncing` reads for a connector connection (true after a request until an outcome is recorded or five minutes pass), and `host.recordSync` `{ ok: true }` now also sets the success time. `schema.get`'s connectors gain `syncable`. On Connected accounts one menu rule serves every row (Settings, Sync now, Reconnect, Disconnect, Remove), one badge rule says "Needs reconnect" or "Needs attention", one table gives the sync error words (Outlook's two codes included), and the settings view shows Labels and Calendar for Google only while Blocked senders, Filters and Contacts show for any connection that captures (closes #1172).
