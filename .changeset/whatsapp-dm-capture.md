---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Core captures a second message channel, `whatsapp`. Migration `0017` adds the channel; a connector that carries it names each message's channel (or takes the one it carries), is connected by a phone number (`connections.create` normalises it to E.164 and makes the own phone identity), and declares its connections' default contact policy. `schema.get` lists each connector's `address_kind`. `interactions.create` accepts `channel: "whatsapp"`.
