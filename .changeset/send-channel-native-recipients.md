---
'@vibase/server-d1': patch
'@vibase/sdk': patch
---

`messages.send` accepts a phone number in E.164 form (`+14155550100`) in `to`, beside an email address, so each channel answers with its own refusal. A WhatsApp reply that passes a number is now `422 recipients_not_allowed` ("send no recipients") instead of "Invalid email address", and an email send with a phone in `to` is `400 validation_error`. `cc` and `bcc` stay email only. Nothing new is sent to a phone yet: template sends come later.
