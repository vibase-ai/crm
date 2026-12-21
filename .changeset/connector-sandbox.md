---
'@vibase/server-d1': minor
'@vibase/connector-sandbox': minor
---

The sandbox, `@vibase/connector-sandbox`: an email connector with no provider behind it, versioned and released on its own, only when it changes (its first version is 0.10.0). Its published package has no dependencies and the kit as a peer dependency (`>=` the kit it was built with, `<1`); install it with `npm install @vibase/connector-sandbox @vibase/connector@<your server version>`. Install it with one line in `connectors/sandbox.ts`, connect an address, inject inbound mail with the new `messages.inject` (`POST /api/v1/messages/inject`, `messages:write`), and reply with `messages.send`, which now sends through any connector connection that can send. `connections.delete` and `connections.purge` work on a connector's connection (the purge record's `provider` is the provider id) and tell the connector once, after the unit. `release:check` composes the Worker with the released sandbox.
