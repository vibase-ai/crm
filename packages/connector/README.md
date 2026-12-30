# @vibase/connector

The kit a Vibase connector is written with: `defineProvider`, `defineConnector`, the contract types, the host interface and the claim matcher. A connector is trusted code that your instance bundles into its Worker on deploy; it connects an outside provider (email, later direct messages) to the instance's capture and send.

## Install

```bash
npm install @vibase/connector
```

The package is ESM only, ships its own type declarations and has no dependencies. Install it at the same version as `@vibase/server-d1`: a deploy refuses a folder whose kit is at another version. A connector depends on the kit as a peer, so the folder holds this one copy.

## One file

```ts
import { defineConnector, defineProvider } from '@vibase/connector'

const provider = defineProvider({ id: 'acme' })

export default defineConnector({
  id: 'acme-mail',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  receives: { where: { kind: ['mail'] } },
  // `connect` is asked to connect an address; it answers the account and what it will do (or `{ refused: { code, message } }`).
  connect: async ({ address, capabilities }) => ({ account_id: address, capabilities }),
  // `handle` runs for each event the claim accepts, with a host bound to this connector.
  handle: async (event, host) => {
    const [connection] = await host.connections()
    if (connection) await host.capture(connection.id, [/* CapturedMessage, at most 25 per call */])
  },
})
```

Save it as `connectors/acme-mail.ts` in your instance folder: the file name is the connector's id. To install a package, one line is enough: `export { default } from '@vibase/connector-acme'`.

## The claim

`receives` says which of the provider's events reach the connector: every `where` key is a dotted path into the event, with the values it accepts. No `where` accepts every event of the provider; no `receives` accepts none. Two connectors of one provider must not accept the same event: the deploy refuses them unless some shared key has disjoint values. `matchesClaim` and `claimsIntersect` are the functions the deploy uses.

## The host

`handle(event, host)`, `send`, `reconcile` and `inject` are given a host bound to the connector. It acts only on this connector's live connections and refuses any other by name:

- `host.connections()` lists them (`id`, `capabilities`, `address`); `host.setStatus(id, 'active' | 'reauth_required' | 'suspended', reason?)` changes one. The reason is a code (a lower-case letter, then lower-case letters, digits and underscores, at most 64; anything else is `invalid_reason`): it is stored with the change, read by agents and owners as the connection's `last_error_code`, and cleared when the status becomes `active` or the person reconnects.
- `host.capture(id, messages)` writes at most 25 messages per call through Vibase's own capture, as the connection's owner. The connection must be active and hold `capture`. A `CapturedMessage` is plain data: ids, `occurred_at`, participants, `text` and optional `html`, attachments with their bytes, and the raw original as bytes. It answers `{ captured, existing, skipped }`; a message already captured counts as `existing`, so a provider's retried delivery is safe.
- `host.settings()` reads the owner's settings of your provider; `host.credentials(id)` and `host.storeCredential(id, credential)` read and keep a connection's credential, sealed at rest.
- `host.recordSync(id, { ok: true } | { ok: false, code })` reports the outcome of a sync (a history import, a periodic read) on the connection: owners and agents read it as the connection's `last_synced_at` and `last_error_code`. `{ ok: true }` sets the success time and clears the error; a failure sets the code (the same shape as a status reason, else `invalid_reason`) and keeps the last success. It writes no event and the connection must be yours. Call it at the end of a sync, not at its start: a connection shows "not synced yet" until you record one, and `syncing` is for Google mailboxes only.
- `host.known(id, providerMessageIds)` answers which of at most 100 provider message ids this connection has already captured, in the order asked, so you skip fetching a message you have. `host.cursor(id, name)` and `host.setCursor(id, name, value | null)` keep one string per connection and name (a provider's resume point, such as a delta link; `name` is a lower-case letter then lower-case letters, digits and hyphens, at most 40; a value is 1 to 8,192 characters). They are your connector's own, write no event, take no lease (make runs that may overlap harmless) and go with the connection's purge.
- `host.workflow(name)` is the binding (`create`, `get`) of a Workflow this connector declared under `workflows`: `workflow_unknown` for any other name, `workflow_unavailable` when the instance has no binding for it.

A refusal is a `ConnectorHostError` whose `code` is one of `ConnectorHostErrorCode`: `connection_not_found`, `connection_not_owned`, `connection_not_active`, `capability_missing`, `too_many_messages`, `too_many_ids`, `invalid_cursor`, `invalid_message`, `invalid_status`, `invalid_credential`, `workflow_unknown`, `workflow_unavailable`, `credentials_key_missing`, `settings_unreadable`.

## Webhooks

A provider that declares `ingress` receives requests of any method at `/connectors/<provider>/...`, with no Vibase sign-in: `ingress(request, settings)` checks the request and answers `{ events }`, or `{ refused: { status, code, message? } }` with a `4xx` status for one it rejects. A result may also carry `respond: { status, content_type, body }` (a status from 200 to 599): Vibase then answers the request with exactly that, after routing the events (a provider's validation handshake, such as Microsoft Graph's `validationToken`, carries none). Each event goes to the one connector whose claim accepts it; an event nobody claims is ignored. A connector that throws answers `500 connector_failed` for that request only, and the provider's retry is safe.

## Inbound presets

A connector can contribute integrations for inbound webhook endpoints: `inbound: { 'my-provider': { verify, event_id?, unsigned?, normalize? } }`, one entry per integration name (a lower-case letter, then lower-case letters, digits and hyphens, at most 40). A connector that only does this declares no `channels`, `capabilities` or `connect`; it has no connection, and `connections create` refuses it. An endpoint made with `integration: 'my-provider'` takes the preset's verification and event id by name.

- `verify` is either one of the built-in schemes as data (`{ scheme: 'hmac', signature_header, signature_encoding, signature_prefix? }`, `{ scheme: 'hmac_timestamped', signature_header }` or `{ scheme: 'standard_webhooks' }`), expanded into the endpoint so it keeps verifying if the connector is removed, or an async callback `({ body, headers, secrets }) => boolean`. The callback gets the raw bytes, the request's headers as received and the endpoint's secrets (the current one, then the previous one for 24 hours after a change), and has one second: `false`, a throw or a timeout is a failed check (`401`). A callback endpoint answers `503` while the connector is not installed.
- `event_id` says where the provider puts its event id, as data: `{ header }` or `{ field }`. `unsigned: true` lets an endpoint of the integration be created without a signature (`signed: false`).
- `normalize(body)` turns a stored delivery (`content_type`, `headers`, `body`, `json`, `form`) into `{ form?, submitter?, answers }` for `inbound-webhooks capture` when the call leaves those out. Answers over the limits are cut, and a throw is `422 normalize_failed`.

`hmac(algorithm, key, data, encoding)` (SHA-256 or SHA-1, hex or base64), `timingSafeEqual`, `base64Encode`, `base64Decode`, `hexEncode` and `hexDecode` are the helpers a callback needs; compare a signature with `timingSafeEqual`, never `===`.

## Workflows and ticks

`workflows: { key: Class }` brings Cloudflare Workflows: each class is a plain class with `run(event, step, host)`, and the deploy exports it under its class name, binds it (`CONNECTOR_<ID>_<KEY>`) and names it `vb-<id>-<key>-<env>` (at most 64 characters; the key follows the id rule). Core constructs the class with the Workflow's own `ctx` and `env` and passes the host bound to your connector as the third argument. Do the work in `step.do` and return plain data from each step.

`tick: { every_minutes, run }` is a schedule: `every_minutes` is a whole number from 1 to 1440, and core's per-minute tick calls `run(host)` when the UTC minute since the epoch divides by it. A tick only dispatches (start a Workflow run, queue a step); it adds no cron trigger, runs after Vibase's own work under a deadline of 10 seconds per connector, and one that throws is logged by connector name and error class while the next connector's tick still runs. A tick Cloudflare misses is not caught up.

## Test it

`createFakeHost({ connections, settings, credentials, workflows })` is a host with nothing behind it, for your own tests. It refuses what the real host refuses with the same codes (a capture on a connection it was not seeded with, without `capture`, not `active`, or over 25 messages) and records what your connector did in `host.recorded` (`captures`, `statuses`, `storedCredentials`, `workflowCreations`).
