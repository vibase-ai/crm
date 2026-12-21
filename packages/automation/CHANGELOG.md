# @vibase/automation

## 0.10.0

### Minor Changes

- 835f97f: The narrowed client checks arguments as well as operations: `vibase.deals.list({ contact_id })` is a type error naming `contacts:read` and `associations:read` unless `scopes` holds them, and likewise a sort value such as `last_contacted_at` or `include: 'associations'`, on the call, `.all` and `aggregate`. `.propose` is not narrowed. A map generated before this release leaves arguments unchecked.
- 5f1f54e: An automation file can start from an inbound webhook. `inbound(name, options?)` goes in `on` in place of event types: `inbound('github')` references an endpoint that must exist, `inbound('tally-demo', { integration: 'tally' })` and `inbound('github', { verify: hmac({ header, encoding, prefix? }), eventId: eventId({ header }) })` declare it, with the builders `hmac`, `hmacTimestamped`, `standardWebhooks`, `none` and `eventId`. `on` holds event types or `inbound()` entries, never both; `run` receives `inbound_webhook.received`, typed, and `scopes` must include `inbound_webhooks:read` (a type error otherwise). `vibase-server upgrade`, `redeploy`, `deploy` and `automations deploy` now reconcile the endpoints the files name before any automation's subscription: they create a declared endpoint, update one that differs from its file (the code wins; the secret is kept), refuse two files that declare one name differently, an integration no connector in `connectors/` offers, and a reference to an endpoint that exists nowhere, all before any change, and never delete an endpoint. Each inbound automation's subscription is `inbound_webhook.received` with `where.endpoint` naming its endpoints. The deploy key must hold `inbound_endpoints:read` and `inbound_endpoints:write` when a file names an endpoint; the deploy command's help now names all six scopes of the deploy agent. On an instance whose server has no endpoints yet, `upgrade` plans every declared endpoint as created after the server deploy, and `automations deploy` alone is refused.

### Patch Changes

- Updated dependencies [835f97f]
- Updated dependencies [cb64c87]
- Updated dependencies [482f1f4]
- Updated dependencies [402f97a]
- Updated dependencies [e88a9f6]
- Updated dependencies [4b20dba]
- Updated dependencies [0505c14]
- Updated dependencies [940442f]
- Updated dependencies [140fe8a]
- Updated dependencies [87aa669]
  - @vibase/sdk@0.10.0

## 0.9.0

### Minor Changes

- 37b3b1a: Breaking: `@vibase/automation` is the runtime of the shared automations Worker (one Worker for every automation of a folder). It gains `createRouter` and `register`: the router starts the Workflow of `POST /<name>`, and `automation.client(env)` reads the agent key from the secret `VIBASE_API_KEY_<NAME>` named after the automation's file, and throws a `NonRetryableError` naming the secret when it is absent or the declaration is not registered. A declaration no longer has `fetch`, and `AutomationEnv` and `ClientEnv` hold `VIBASE_URL` only: `WEBHOOK_SECRET`, `VIBASE_API_KEY` and the single `AUTOMATION` binding are gone, with no fallback.

### Patch Changes

- 0d54552: The shared automations Worker's router writes one line per request that starts with `[automation:<name>]` (an unknown name is tagged `[automations]`; failures go to `console.error`; no line carries the body), and the errors the client raises (an unregistered declaration, a missing key secret, a mapped 4xx answer) start with the same tag.
- Updated dependencies [e975aed]
- Updated dependencies [aef5c65]
  - @vibase/sdk@0.9.0

## 0.8.0

### Minor Changes

- f55d72b: An automation declares which events start it with `where` and `becomes`, in place of `when`. `defineAutomation({ on: ['deal.stage_changed'], becomes: { stage_id: { in: wonStageIds } }, where: { amount_minor: { gte: 10_000_000 } } })` takes the SDK's typed filters, keyed by the filters of the list operation of each resource in `on`: a field that is not a filter of every type in `on`, an operator its kind lacks or an operand of the wrong type is a type error, a workspace's own `__c` fields included. `when` is gone from the declaration and the receiver, which no longer checks anything beyond `on`: `vibase-server automations deploy` writes `where` and `becomes` to the automation's subscription, so Vibase sends only the events that meet them, and a subscription that differs from the file counts as a change in the plan. A deploy against a server from before webhook conditions fails at the subscription step with the server's message; run it again after `vibase-server upgrade`. The generated SDK files carry the link from each event type to its list operation (`x-vibase-list` in the `api` document, `list` in the event table, `BuiltInEventsLists`), so run `vibase gen types` again for a workspace's own types. `@vibase/sdk` also exports `serialiseFilter` and `builtInOperations`.

### Patch Changes

- Updated dependencies [f55d72b]
- Updated dependencies [0a4f268]
  - @vibase/sdk@0.8.0

## 0.7.1

### Patch Changes

- @vibase/sdk@0.7.1

## 0.7.0

### Minor Changes

- 3e3d09f: `@vibase/automation`, new: write a Vibase automation as one file. `defineAutomation({ on, scopes, when? })` is the declaration and the Worker's request handler (it checks the webhook signature and starts one Cloudflare Workflow run per event), `Automation` is the base class of the Workflow that holds the steps, and `automation.client(env)` is the typed `@vibase/sdk` client with the automation's agent key. It is released with the CLI, the server and the SDK at the same version and depends on `@vibase/sdk` at that version.
- cf3c80b: The compiler checks an automation's scopes. `defineAutomation`'s `scopes` must be literals from the map's vocabulary and must include `events:read`, and `automation.client(env)` is narrowed by them: a call outside the declared scopes (closed under `write` => `request_approval` and `read` => `read_metadata`) is not callable and names the missing scope, and `.propose` needs the target's `request_approval`. Types only; nothing changes at run time. A map written before this release checks nothing until `vibase gen types` is rerun.

### Patch Changes

- Updated dependencies [0404d33]
- Updated dependencies [e38ae67]
- Updated dependencies [f3c2fc6]
- Updated dependencies [f9fe820]
- Updated dependencies [1a09c0f]
- Updated dependencies [cf3c80b]
- Updated dependencies [ac56133]
  - @vibase/sdk@0.7.0
