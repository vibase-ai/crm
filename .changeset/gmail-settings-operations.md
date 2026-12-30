---
'@vibase/server-d1': minor
'@vibase/sdk': minor
'@vibase/cli': patch
---

Gmail's settings (the Google client and the optional push values) are now the provider `gmail` of the connector settings operations: `connector_settings.list` leads with Gmail's entry, and `.get`, `.update` and `.delete` take `gmail` as the provider (`GET`, `PATCH` and `DELETE /meta/v1/connector-settings/gmail`, also as MCP tools and as `vibase connector-settings … gmail`). The entry adds a `gmail` object (push, problems, instance, push endpoint, connections, usable), and `confirm_reconnect` is in the update body and the delete query. The owner-only route `/connector-settings/gmail` is removed, and a PUT of it becomes a PATCH where a setting left out is unchanged and `null` clears. The app's Gmail setup calls the operations; nothing changes on the page.
