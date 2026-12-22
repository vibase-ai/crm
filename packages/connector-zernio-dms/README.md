# @vibase/connector-zernio-dms

The Vibase Zernio direct-message connector. It brings the WhatsApp Business number you connected to [Zernio](https://zernio.com) into your instance: every new message, in both directions, is captured as a WhatsApp message beside your contacts, and an agent with the right permission replies through the same `messages.send` it uses for email. Zernio holds the WhatsApp credentials; this connector only needs a Zernio API key and the secret of one Zernio webhook.

## Install

```bash
npm install @vibase/connector-zernio-dms @vibase/connector@<your server version>
```

The connector has a version of its own and is released only when it changes. Install it together with the kit at the version of your `@vibase/server-d1` (the kit is a peer dependency, `>=` the kit it was built with and `<1`; the deploy refuses a kit at another version than the server's), then save a one-line file in your instance folder and deploy:

```ts
// connectors/zernio-dms.ts
export { default } from '@vibase/connector-zernio-dms'
```

## Use it

1. In Zernio, create an API key and copy it. It stays with your instance: Vibase never prints it.
2. In Zernio, create one **v2** webhook (`POST /v2/webhooks`, or the dashboard) with the URL `https://<your instance>/connectors/zernio/webhooks` and the events `message.received` and `message.sent`. Copy the signing secret it answers; it starts with `whsec_`.
3. Save both as the owner, as the provider `zernio`'s settings: `api_key` and `webhook_secret`.
4. Connect the number: `connections.create` with `connector: "zernio-dms"` and the number as the address (`+14155550100`, in any usual spelling). The number must be a connected WhatsApp Business account in your Zernio workspace.

What it does:

- **Capture.** A delivery is verified as a Standard Webhooks request over its raw bytes with a five-minute tolerance, and anything else is refused `401`. A message is captured on the connection of its Zernio account, keyed by its WhatsApp message id, so a redelivery is captured once. Attachments are fetched with your key at capture. A message whose other side has no phone number, and a group conversation, are skipped.
- **No contacts by default.** A number Vibase does not know stays an unattached phone identity; a number already on a contact links to it. Turn contact creation on with `connections.update` (`contact_creation`).
- **Replies.** `messages.send` on a WhatsApp thread posts to the conversation in Zernio with the send's `client_ref` as the idempotency key, and the sent copy is captured at once. WhatsApp allows a free-form reply only within 24 hours of the contact's last message; Zernio's refusal after that (`template_required`) is the send's outcome, and starting a conversation needs a template, which Vibase does not send yet.
- **History, an hourly sweep and account health.** Connecting starts a `backfill` Workflow that copies every conversation Zernio holds (text; attachments only for live messages). An hourly `sweep` re-reads the last 48 hours, reads the account first and sets `reauth_required` when Zernio says it needs reconnecting or refuses the key, and restores `active` when it is healthy again.

Zernio keeps message content by default unless zero content retention is on in your workspace, and then the webhook is the one time the content reaches you.
