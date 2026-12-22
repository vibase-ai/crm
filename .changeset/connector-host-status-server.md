---
'@vibase/server-d1': minor
---

A connector's host lists each connection's `status`, so the Zernio connector's hourly sweep skips a suspended connection and restores `active` only from `reauth_required`.
