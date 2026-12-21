---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A form can have no browser intake. Every form answer now carries `intake` (`browser`, or `none` for a form that an inbound webhook captures into), and `public_id`, `email_field` and the other identity fields are nullable in it; `forms list` filters by `intake`. `forms create` is unchanged and makes browser forms only. A captured form can be renamed and deleted but its mapping, consent text, challenge, allowed origins and enabled flag cannot be changed, and `/f` never reaches it. Migration `0016` rebuilds `forms` (every existing form is a browser form).
