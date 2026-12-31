---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

The owner of an Outlook connection (or any email connector's connection) corrects its address in the connection's settings on Connected accounts, or with `vibase connections update <id> --address you@outlook.com`: `connections.update` takes `address`, which becomes the connection's own identity (the old one stays as history) and is kept when the mailbox is reconnected. A Google connection and a phone-addressed connection refuse it with `409 address_not_editable`, and an address another connected account of the same provider captures with `409 capture_owned`. Microsoft does not report a personal account's own address, so the address Vibase showed could be wrong.
