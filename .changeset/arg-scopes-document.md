---
'@vibase/server-d1': minor
---

The OpenAPI documents say which filters, sort values and `include` need scopes beyond an operation's own: `x-vibase-scope.args` (`deals.list`'s `contact_id`, `contacts.list`'s `sort=last_contacted_at`, `include=associations`), and the API reference lists them under the operation's scope. What the server checks is unchanged.
