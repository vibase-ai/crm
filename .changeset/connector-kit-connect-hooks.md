---
'@vibase/connector': minor
---

`connect(input, host)` is given the host bound to its connector (its provider's `settings()`, its own `connections()`), and `HostConnection` names the connection's `account_id`. A connector may declare `connected(connection, host)`, which runs once after a connection commits (a throw is logged and never undoes it). `SendInput` carries the send's `channel`: `email` for an email connector, the thread's channel for a reply on a direct-message thread. The fake host lists `account_id`. Additive in contract 1: a `connect` that declares one parameter still compiles.
