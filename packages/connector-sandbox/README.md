# @vibase/connector-sandbox

The Vibase sandbox: an email connector with no provider behind it. Connect an address to it and your instance has a mailbox that is entirely yours to drive: an agent injects inbound mail, replies with `messages.send`, and the whole path (capture, threads, contacts, approvals, webhooks) runs as it would for Gmail, with nothing leaving the instance.

## Install

```bash
npm install @vibase/connector-sandbox @vibase/connector@<your server version>
```

The sandbox has a version of its own and is released only when it changes. Install it together with the kit at the version of your `@vibase/server-d1` (the kit is a peer dependency, `>=` the kit it was built with and `<1`; the deploy refuses a kit at another version than the server's), then save a one-line file in your instance folder and deploy:

```ts
// connectors/sandbox.ts
export { default } from '@vibase/connector-sandbox'
```

## Use it

1. Connect an address (any address works; it is lower-cased as the account): `POST /meta/v1/connections` with `{ "connector": "sandbox", "address": "me@example.test" }`, signed in as a person.
2. Inject mail: `POST /api/v1/messages/inject` with the connection id, a sender, recipients, a subject and text. Name `in_reply_to_message_id` to thread it with an earlier message.
3. Reply: `POST /api/v1/messages/send` on the same connection. The sandbox answers `sent` at once and captures its own sent copy, so the thread shows both sides.
4. Remove it: `POST /meta/v1/connections/<id>/purge` takes the connection and the mail only it brought.

The sandbox keeps no state and scripts no replies; a reply from the other side is another inject. Every Message-ID it makes is at `sandbox.invalid`.
