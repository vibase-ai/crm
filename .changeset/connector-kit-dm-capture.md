---
'@vibase/connector': minor
---

A captured message may name its `channel` (required when the connector carries more than one message channel), and `defineConnector` takes `address_kind` (`email` or `phone`, default `email`) and `contact_creation` (`none`, `sent` or `sent_and_received`, default `sent`), refusing any other value. `whatsapp` joins `CONNECTOR_CHANNELS`. The fake host checks a message's channel as core's host does. Additive in contract 1.
