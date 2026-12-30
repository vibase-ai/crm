---
'@vibase/server-d1': patch
---

Connected accounts: every installed connector that has settings (Zernio, Microsoft for Outlook, a connector you wrote) is now a row of the owner's Channels card, as Gmail is, with **Add**, **Edit** and **Remove**. Its form opens on its own page (`?channel=<provider>`), with words for field names ("Client ID", "API key") instead of the setting names, and the separate Connector settings card is gone. The app calls the `connector_settings` operations; nothing changes in them.
