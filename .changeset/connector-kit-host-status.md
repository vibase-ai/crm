---
'@vibase/connector': minor
---

`HostConnection` names the connection's `status` (`active`, `reauth_required` or `suspended`), so a connector's tick can skip a suspended connection and a Workflow can restore `active` only from `reauth_required`. The fake host lists it (`active` unless a seeded connection says otherwise). Additive in contract 1.
