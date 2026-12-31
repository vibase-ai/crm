---
'@vibase/connector-outlook': patch
---

The Outlook sync now records its outcome on the connection: `last_synced_at` is set when a sync (the connect backfill or a later one) brings the mailbox up to date, and an outage past the retries stores `microsoft_unavailable`. The Connected accounts row no longer says "Not synced yet" after a successful sync.
