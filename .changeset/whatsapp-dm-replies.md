---
'@vibase/server-d1': minor
'@vibase/sdk': patch
---

`messages.send` replies on a WhatsApp thread through a direct-message connector: a reply names no recipients (`422 recipients_not_allowed` when it does), goes to the thread's one other participant from the connection's own number (`409 no_counterpart` otherwise), and honours do-not-contact on that contact; `new` on a direct-message connection is `422 template_required`. An email send is otherwise unchanged, with two differences for a reply: its recipient count is checked after the connection and the anchor, so a connection or anchor refusal (409) now comes before a `400 validation_error` for no recipients, and a reply proposed with no recipients is accepted when proposed and refused at approval with `400 validation_error`. A connector's `connect` is given its host and its optional `connected` hook runs once after the connection commits.

`messages.send`'s summary and description in the SDK's types name both shapes.
