---
'@vibase/cli': minor
---

`vibase gen types` writes `arg_scopes` and `value_scopes` into the map, so an automation's compiler can check a filter, a sort value or an `include` against the declared scopes. Rerun it after upgrading.
