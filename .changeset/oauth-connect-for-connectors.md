---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A connector that connects through the browser is connected with `connections.authorize { connector, capabilities? }`, which answers the provider's consent URL (`{ provider: "google" }` is as before; exactly one of the two is given). Core serves the callback, `GET /connectors/<provider>/oauth/callback` (register that URL with the provider), with Google's checks: the signed state, the person's session, `connections:write`, then the connector's `complete`, the connect unit and `connected`. A person who connects an account again reconnects the live connection: its credential is replaced, its status becomes `active` and `connection.updated` is emitted. `connections.create` on such a connector answers `422 authorize_required`; the callback adds the connect error `connector_failed`; the callback needs `OAUTH_STATE_SECRET` and `CREDENTIALS_KEY`, not Google's settings. `schema.get` lists each connector's `connect` (`direct` or `oauth`). The Connected accounts page offers Connect and Reconnect for such connectors.
