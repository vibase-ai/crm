---
'@vibase/connector-outlook': minor
'@vibase/server-d1': minor
---

Every Outlook send (new mail and reply) sets the message's `from` to the connection's address, so it leaves as the address the approver saw instead of whichever sender Microsoft picks. When Microsoft refuses that sender (`ErrorSendAsDenied`) the send ends `provider_rejected` naming `send_as_denied`, the draft is deleted and the connection stays active; it was reported as `permission_missing` before.
