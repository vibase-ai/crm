---
'@vibase/automation': minor
---

The narrowed client checks arguments as well as operations: `vibase.deals.list({ contact_id })` is a type error naming `contacts:read` and `associations:read` unless `scopes` holds them, and likewise a sort value such as `last_contacted_at` or `include: 'associations'`, on the call, `.all` and `aggregate`. `.propose` is not narrowed. A map generated before this release leaves arguments unchecked.
