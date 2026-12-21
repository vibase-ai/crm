---
'@vibase/sdk': minor
---

The generated operation map carries `arg_scopes` and `value_scopes` on the operations whose filters, sort values or `include` need extra scopes, read from `x-vibase-scope.args`; the generator refuses an `args` entry naming an argument or a value the operation does not have. Types only: the runtime table is unchanged. Rerun `vibase gen types` to refresh a workspace map.
