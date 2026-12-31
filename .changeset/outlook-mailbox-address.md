---
'@vibase/server-d1': patch
---

Outlook: a Microsoft account signed in by an alias no longer takes the sign-in name as its mailbox address. The connection's address is the account's `mail`, else its primary `SMTP:` proxy address, and the sign-in name only when Microsoft reports neither, so two different mailboxes no longer collide on `capture_owned`.
