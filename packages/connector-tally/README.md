# @vibase/connector-tally

The Vibase Tally connector. It verifies the signed webhook deliveries Tally sends and turns a form response into a form submission, so a Tally form can feed your instance with no code of your own. It has no connection, no channel and no OAuth: it contributes one inbound preset, `tally`, to the endpoints you create.

## Install

```bash
npm install @vibase/connector-tally @vibase/connector@<your server version>
```

Tally has a version of its own and is released only when it changes. Install it together with the kit at the version of your `@vibase/server-d1` (the kit is a peer dependency, `>=` the kit it was built with and `<1`; the deploy refuses a kit at another version than the server's), then save a one-line file in your instance folder and deploy:

```ts
// connectors/tally.ts
export { default } from '@vibase/connector-tally'
```

## Use it

1. Create an endpoint from the preset: `inbound_endpoints.create` with `integration: 'tally'`. Its URL is `/in/<public_id>`; paste that URL into the form's Webhooks integration in Tally.
2. Signing is optional in Tally. For a signed endpoint, give Tally a signing secret and store the same one with `inbound_endpoints.set_secret` (or paste the secret Vibase generated into Tally). For an unsigned one, create the endpoint with `signed: false`.
3. Each delivery is stored as a receipt. `inbound_webhooks.capture` with the receipt's id turns it into a form submission: the form is named by the Tally form's name, the submitter is the first email (else the first phone number) and every answer is stored by its label.

What it does with a delivery:

- **Signature.** `Tally-Signature` is the base64 HMAC-SHA256 of the raw request body. The body is checked as received, never re-serialised, and compared in constant time against the endpoint's current and previous secret.
- **Duplicates.** Tally retries a failed delivery for about a day, and its signature carries no timestamp, so the preset names `eventId` as the event id and a repeated delivery is answered as a duplicate.
- **Answers.** Only a `FORM_RESPONSE` event is a submission. Choice, dropdown, multi-select and ranking answers are the option texts, not their ids; a checkbox group is its checked texts (the per-option true/false fields are left out); files and signatures are their URLs; a matrix is one `row: column` text per row; empty answers are left out.
