---
'@vibase/server-d1': patch
---

The D1 Worker now reads `GMAIL_BACKFILL_DAYS` and `ATTACHMENT_MAX_BYTES`. Before, setup accepted them but the Worker ignored them and used the defaults (30 days, 50 MiB). A value that is not a whole number from 1 to 999999999 now turns Gmail capture off and logs which variable is wrong, as setup already refuses it (#752, fixed in #1139 by @DBrotkatze).
