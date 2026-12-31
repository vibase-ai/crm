---
'@vibase/server-d1': patch
---

Connecting a mailbox no longer fails with `capture_owned` because a connection at another provider holds the same email address: the guard counts only the connecting provider's connections (an email address names a mailbox only at the provider that hosts it, so a Microsoft account with a Google-hosted alias connects beside the Gmail connection). A phone number stays one account across providers. Two connections may now share one address identity.
