---
'@vibase/connector-outlook': patch
---

Outlook: when Microsoft reports no `mail` for the account (a work or school mailbox), the connection's address is its primary `SMTP:` proxy address, and the sign-in name only when neither is reported.
