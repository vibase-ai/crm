---
title: The sandbox
description: Try capture, threading, replies, meetings and approvals on your own instance with a mailbox and calendar that have no provider behind them, driven by an agent.
---

The sandbox is an email and calendar connector with nothing behind it. You connect an address to it, an agent injects mail to that address, and the agent replies with the same `messages.send` it would use for Gmail. Capture, threads, contacts, approvals and webhooks all run as they do for a real mailbox; nothing leaves your instance, and no Google account is involved. Use it to build and test an agent before it touches real mail.

A connector runs as part of your instance with the same access as Vibase itself. Install only connector code you trust or have reviewed. The sandbox is published by Vibase, as is `@vibase/connector`, the kit it is written with.

## Install it

In your instance folder (the one that holds `vibase.json`), install the package together with the kit at the version of your `@vibase/server-d1` (the connector has a version of its own, and npm would otherwise pick the newest kit, which the deploy refuses with the command to run), and add a one-line file named for the connector:

```bash
npm install @vibase/connector-sandbox @vibase/connector@<your server version>
```

```ts
// connectors/sandbox.ts
export { default } from '@vibase/connector-sandbox'
```

Commit it and deploy as usual (`git push` for a button install, or `vibase-server redeploy`). The deploy prints `connectors: sandbox`, and `schema.get` lists it under `connectors` with `injects` `email` and `calendar`.

## Connect an address

A person signed in connects it, as for any connector. Any address works; the account is the address in lower case:

```bash
curl -X POST "$VIBASE_URL/meta/v1/connections" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"connector":"sandbox","address":"me@example.test"}'
```

The answer is the connection, with `capabilities` `capture` and `send`. A connection that captures also owns the address for capture: connect it without `capture` if another connection already captures that address.

## Inject mail and reply

An agent holding `messages:write` injects an inbound message:

```bash
curl -X POST "$VIBASE_URL/api/v1/messages/inject" \
  -H "Authorization: Bearer $AGENT_KEY" -H 'content-type: application/json' \
  -d '{"connection_id":"<id>","from":{"address":"ann@example.test","name":"Ann"},"to":["me@example.test"],"subject":"A question","text":"Can you help?"}'
```

It answers `201` with `message_id` and `thread_id`. The message is captured exactly as a provider's delivery would be (the raw original is kept as an `.eml`, the sender gets an identity, and a contact appears when you reply), and `message.created` reaches any webhook subscribed to it.

Reply with `messages.send` on the same connection (`mode: reply`, the `thread_id`). The sandbox answers `sent` at once and captures its own sent copy, so the thread shows both sides, the outbound message is marked as sent by the connection, and the recipient becomes a contact. A reply from the other side is another inject: name the sent message in `in_reply_to_message_id` and it joins the thread.

The sandbox keeps no state and scripts no replies. Every Message-ID it makes ends in `@sandbox.invalid`, a domain that never resolves.

## Meetings

An agent holding `calendar_events:write` injects a meeting, or changes one the connection already has:

```bash
curl -X POST "$VIBASE_URL/api/v1/calendar-events/inject" \
  -H "Authorization: Bearer $AGENT_KEY" -H 'content-type: application/json' \
  -d '{"connection_id":"<id>","title":"Intro call","start_at":"2026-12-15T10:00:00Z","end_at":"2026-12-15T10:30:00Z","attendees":[{"address":"ann@example.test"}]}'
```

It answers `201` with `calendar_event_id` and `outcome` (`created`, `updated` or `unchanged`). The organizer is the connection's address and is accepted. Give both `start_at` and `end_at` as dates (`2026-12-20`, `2026-12-21`) for an all-day meeting; the end is the day after the last. To move, cancel or restore it, send the same call with `calendar_event_id` and only what changes: new times, `status: "cancelled"` on its own, `status: "confirmed"` on a cancelled one, or `attendees` (the list replaces the stored one, so send each person's `response`). `calendar_event.created` and `calendar_event.updated` reach webhooks as for a Google calendar, and `vibase calendar-events list --contact-id <id>` finds it.

A new meeting passes the same three switches as a Google calendar's, all off until the connection's owner turns them on with `connections.update`: it is left out (`409 inject_not_captured`, naming the switch) if it is private (`capture_private_events`), has nobody from outside (it needs `capture_internal_events` and `capture_events_without_contact`, since nobody on it can be a contact) or none of its outside people is a contact yet (`capture_events_without_contact`). Create the contact first, or turn the last one on. An inject never creates a contact, and a change to a meeting the connection already has is always applied.

## Remove it

`POST /meta/v1/connections/<id>/purge` with `{"confirm":"me@example.test"}` (a signed-in person) disconnects the connection and deletes the mail and the meetings only it brought. Contacts and identities stay.
