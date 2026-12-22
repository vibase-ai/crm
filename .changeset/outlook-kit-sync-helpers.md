---
'@vibase/server-d1': minor
'@vibase/connector': minor
---

The connector kit gains the helpers a sync connector needs: an ingress may answer the request itself (`IngressResult.respond`, for a provider's validation handshake), `host.known(connectionId, providerMessageIds)` answers which provider message ids a connection has already captured, and `host.cursor` and `host.setCursor` keep a connector's own resume point per connection and name (removed with the connection's purge). The Connector settings form on the Connected accounts page also shows the redirect URI to register for a provider whose connector connects through the browser.
