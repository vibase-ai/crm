---
'@vibase/connector': minor
---

A connectable connector may connect through the person's browser: it declares `authorize(input, host)` (builds the provider's consent URL from the redirect URI, signed state and PKCE challenge core gives it) with `complete(input, host)` (exchanges the code and answers the account, its address, the granted capabilities and the credential core seals), instead of `connect`. Both or neither: `defineConnector` throws for half a pair, and the deploy reader refuses it, and a connectable connector with neither `connect` nor `authorize`, naming the file. `connected` also runs after a reconnect of a live connection, with the same shape; make it idempotent. Additive in contract 1: a connector with `connect` compiles as before.
