---
'@vibase/connector': minor
---

A connector may declare `sync(connection, host)`: what a person's Sync now (`connections.sync`) calls, once the request is recorded. It only dispatches (start your own Workflow for that connection and return). Optional and additive: without it the connector's connections answer `409 connection_not_syncable`. `defineConnector` refuses a `sync` that is not a function; `SyncConnection` is exported.
