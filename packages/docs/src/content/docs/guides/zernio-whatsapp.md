---
title: WhatsApp through Zernio
description: Connect a WhatsApp Business number from your Zernio workspace so its messages are captured and agents can reply, with no contacts made unless you ask for them.
---

The Zernio connector brings a WhatsApp Business number into your instance. Every new message, yours and your customers', is captured beside your contacts, and an agent with permission replies with the same `messages.send` it uses for email. Zernio is a service that holds the WhatsApp credentials for you; Vibase talks to Zernio with an API key and receives its webhooks.

A connector runs as part of your instance with the same access as Vibase itself. Install only connector code you trust or have reviewed. This one is published by Vibase, as is `@vibase/connector`, the kit it is written with.

## What you need

- A Zernio workspace with the WhatsApp number connected. It must be a **WhatsApp Business** number (the Business app or the Cloud API); a personal WhatsApp number cannot be connected to Zernio.
- Billing on the Zernio workspace if you want to reply: without it Zernio refuses sends with a payment error.

## Install it

In your instance folder, install the package together with the kit at the version of your `@vibase/server-d1`, and add a one-line file named for the connector:

```bash
npm install @vibase/connector-zernio-dms @vibase/connector@<your server version>
```

```ts
// connectors/zernio-dms.ts
export { default } from '@vibase/connector-zernio-dms'
```

Commit it and deploy as usual. The deploy prints `connectors: zernio-dms`.

## Give Vibase the two settings

The connector needs two secrets, both from Zernio:

1. **`api_key`**: create an API key in your Zernio workspace. Vibase sends it to Zernio only, as a bearer token.
2. **`webhook_secret`**: create **one v2 webhook** in Zernio, with `POST /v2/webhooks` or in the dashboard. Its URL is `https://<your instance>/connectors/zernio/webhooks`, and its events are `message.received` and `message.sent`. Zernio answers the webhook's signing secret, which starts with `whsec_`; that is the `webhook_secret`. A v1 webhook will not do: it signs differently.

The instance owner saves both as the settings of the provider `zernio`, on the **Channels** card of the Connected accounts page (**Add channel**, then **Zernio**, or **Set up Zernio** when it is the only channel to add) or with the CLI, signed in as the owner. Put the body in a file or on stdin (`--data @settings.json`, or `--data @-`), so the keys are not on the command line:

```bash
vibase connector-settings update zernio --data @settings.json
```

where `settings.json` holds `{"secrets":{"api_key":"<your Zernio key>","webhook_secret":"whsec_..."}}`. `vibase connector-settings get zernio` shows whether each is set.

Neither value is ever shown again. A `webhook_secret` that does not start with `whsec_` is refused, naming the setting.

## Connect the number

A person signed in connects the number. The address is the WhatsApp number, in any usual spelling:

```bash
curl -X POST "$VIBASE_URL/meta/v1/connections" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"connector":"zernio-dms","address":"+14155550100"}'
```

Vibase looks the number up among your Zernio workspace's accounts. It refuses with a code you can act on: `settings_missing` (no API key saved), `account_not_found` (no connected WhatsApp account has this number), `account_needs_reconnection` (reconnect it in Zernio), `zernio_key_rejected` (Zernio refused the key) and `zernio_unreachable` (Zernio did not answer).

## What is captured

- **History, then new messages.** When you connect the number, a background job copies every WhatsApp conversation Zernio holds for it, oldest message first, and then the live webhook keeps it current. History arrives over minutes to hours (Zernio limits requests and the job waits when asked), and running it twice captures nothing twice. Attachments are fetched for live messages only: history brings the text.
- **See whether the history has arrived.** Read the connection (`connections.get`, or `connections.list`) or open Connected accounts. `last_synced_at` is empty ("Not synced yet") until the history copy has finished; then it is set, and the hourly sweep keeps it fresh. `last_error_code` says why not: `zernio_unreachable` while Zernio is not answering (the job retries by itself), `zernio_history_incomplete` if it gave up after seven days, or the reason the connection needs attention (`zernio_key_rejected`, `zernio_account_needs_reconnection`, `zernio_account_not_found`). **Sync now** on the connection's row (or `vibase connections sync <connection_id>`) starts a sweep of the last 48 hours at once instead of waiting for the hourly one; it does not speed up the history copy. There is no progress count: a large number takes hours, and the connection simply stays "Not synced yet" until it ends.
- **A sweep every hour.** Once an hour Vibase also re-reads the conversations Zernio changed in the last 48 hours, so a message whose webhook failed is found within the hour and nothing is captured twice.
- **No contacts are made by default.** A customer whose number Vibase does not know stays an unattached phone identity on the conversation; one whose number is already on a contact is linked to it. To create contacts from the people you write to or who write to you, change the connection's setting: `connections.update` with `contact_creation` of `sent` or `sent_and_received`.
- **Skipped, not guessed.** A message whose other side has no phone number (a WhatsApp username) and a message from a group conversation are skipped.
- **Attachments** are fetched from Zernio at capture, because the links Zernio sends expire. They are fetched together within three seconds; one that is not ready in time, or that Zernio refuses, is left out and the message is still captured.

## When the connection needs you

Each hourly sweep first reads the account in Zernio. If Zernio says the account needs reconnecting, or it is no longer connected, or Zernio refuses your API key, the connection becomes `reauth_required` and nothing more is captured until you fix it: reconnect the account in Zernio or save a working `api_key`. The next hourly sweep finds it healthy and brings the connection back to `active` on its own. A connection you suspended yourself is never changed. A history copy that meets the same problem waits an hour at a time and carries on from where it stopped, and ends after seven days.

## Reply

`messages.send` on a WhatsApp thread, with no recipients, replies in the conversation: the message goes to the thread's one other participant. A reply that names a recipient, a phone number in `to` (the customer's own included) or an address in `cc` or `bcc`, is refused with `422 recipients_not_allowed`. The rules are WhatsApp's:

- A free-form reply is allowed only **within 24 hours of the customer's last message**. After that, or to start a conversation, WhatsApp needs an approved template, which Vibase does not send yet: Zernio's `template_required` is the send's outcome.
- A customer who opted out (`recipient_opted_out`) or a number WhatsApp restricted (`whatsapp_account_restricted`) is refused with that code.

The sent message is captured at once, and Zernio's `message.sent` for it finds it already there.

## Where your data is

Zernio holds the WhatsApp credentials and, by default, a copy of the messages. If you turn on Zernio's **zero content retention**, Zernio keeps identifiers only, and the webhook is the one time the content reaches Vibase: a webhook that fails and is lost cannot be recovered afterwards. Read Zernio's terms and processing locations before relying on it.
