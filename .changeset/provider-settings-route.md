---
'@vibase/server-d1': minor
---

The owner can set an installed connector provider's settings (an API key, a webhook secret) from the Connected accounts page, or with `PUT /connector-settings/<provider>`; `GET` reads them (a secret only as set) and `DELETE` clears them, and `GET /connector-settings` lists the providers that have settings. Gmail's route is unchanged.
