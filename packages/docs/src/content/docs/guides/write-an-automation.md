---
title: Write an automation
description: Write one file that says which Vibase events start it and holds the steps, on Cloudflare Workflows, with @vibase/automation.
---

An automation is your own code, running on Cloudflare Workflows in your own Cloudflare account. Vibase does not run it: when something happens it delivers the event to your instance's own automations Worker (an [automation address](/guides/webhooks/#automation-addresses), reached through a service binding, never over the internet), and your Workflow does the work with its own agent key. `@vibase/automation` is the package that turns that into one file: the declaration of which events start it and which scopes its agent holds, and a class that holds the steps. It does the one-run-per-event start and the client for you, and there is no signature to check.

```bash
npm install @vibase/automation @vibase/sdk
npm install -D @cloudflare/workers-types
```

## The shape of a file

```ts
import { Automation, defineAutomation } from '@vibase/automation'

// What starts a run, and what the automation's agent may do.
const automation = defineAutomation({
  on: ['interaction.created'],                              // the event types that start a run
  scopes: ['events:read', 'interactions:read', 'tasks:request_approval'],
  where: { direction: 'inbound' },                          // optional: the subscription sends only events whose record meets this
})
export default automation

// The steps: one run per event.
export class FollowUpInbound extends Automation<typeof automation> {
  async run(event, step) {
    const vibase = automation.client(this.env)              // signed with the agent's key
    const found = await step.do('read', async () => /* read from Vibase, return plain data */)
    if (/* nothing to do */) return
    await step.do('act', async () => /* propose or write */)
  }
}
```

The deploy builds one Worker from every automation in `automations/` (a file or a folder, see [Where it lives](#where-it-lives)), and its router sends each delivery to the right automation: it answers `200` without starting a run for an event outside that automation's `on`, and otherwise starts one Workflow run with the event's `webhook-id` as the instance id, so a re-delivery finds the run already started. `event.payload` is the Vibase event, typed by the types in `on`; `step` is Cloudflare's `WorkflowStep`.

**One Worker for all.** Your instance has one automations Worker, `vb-automations-<env>`, with no route and no workers.dev address, that holds every automation of the folder (with none, it is an empty Worker that answers `404`). Each automation has its own Workflow and its own agent, scopes and key. This is one trust domain: every automation's code runs in the same Worker and can read every automation's key from its environment. An agent's scopes are what that automation is allowed to do and what the owner reads and the server enforces; they are not a wall between automations' code, which already shares a repository and an author. Keep automations of different authors or trust levels in different instances.

The environment an automation sees has `VIBASE_URL`, one key secret per automation (`VIBASE_API_KEY_<NAME>`, the name upper-cased with dashes as underscores) and the Workflow binding of each automation. There is no `WEBHOOK_SECRET` and no signature check: only your instance, through its service binding, can reach the Worker. `automation.client(this.env)` picks the automation's own key for you. Secrets never go in the file.

## How to write an automation

Cloudflare draws a flow diagram of a Workflow from its `run` method, and a retried Workflow replays from the last finished step. These rules keep both working.

- **List at least one event type in `on`, none twice** (`<resource>.<action>`, such as `interaction.created`). Write `scopes` as the owner will read them: [Declare the right scopes](#declare-the-right-scopes) says which.
- **Use `where` and `becomes` for which events matter and `if` for what to do.** `where` is a condition on the record the event carries and `becomes` one on what the event changes it to, each by the filters of the list operation of the event's resource (`vibase schema get` shows them): `where: { amount_minor: { gte: 10_000_000 } }`, `becomes: { stage_id: { in: [wonStageId] } }`. A field must be a filter of every type in `on`, and a wrong field, operator or operand is a type error. The deploy writes them to the automation's subscription, so Vibase sends only the events that meet them and an event that does not costs no delivery and no Workflow run; the receiver does not check them again, and `automations deploy` counts a subscription that no longer holds what the file says as a change. They can only look at the event. A condition they cannot say (an `or`, a field the event does not hold, one that needs a read) is an `if` in `run`. The operators are the list filters' own ([receive only the events you need](/guides/webhooks/#receive-only-the-events-you-need)).
- **Write `step` calls directly in `run`.** The diagram is clearest that way. A step may also sit in a module-level function that `run` calls (it is drawn as a called function). A callback or a method of another class is untested: do not use them.
- **Give each side of a branch its own named step.** `if (...) await step.do('a', ...) else await step.do('b', ...)`, never one step name used on both sides.
- **Branch only on `event.payload` or on what a step returned.** State computed outside a step is not kept across retries.
- **A step returns plain data under 1 MiB.** Write anything larger to R2 and return a reference. A class instance or a function is not allowed, and neither is a client result with an `unknown` field: return the fields you need (`{ request_id: request.id }`), not the whole answer.
- **Let the client decide what retries.** A refusal that a retry cannot change (a `4xx` other than `408`, `409`, `425` and `429`) ends the step at once; a `5xx` or a network error retries.
- **A model call is an ordinary step.** Use any library; later steps use its stored result, so a retry does not call the model again.
- **No input or output at module load.** The deploy command reads the file in Node to learn its `on` and `scopes`, so the top level of the file only declares.
- **Try it with `request_approval` first.** Declare `request_approval` scopes, read the proposals the automation makes in your instance, and change a scope to `write` only when you trust what it does. `write` includes proposing, so a send or an update can still go for approval.

## Example: reply to an email by proposal

An inbound email becomes a proposed reply. The `where` keeps outbound mail and reactions from being delivered, so they start no run; the four steps read the message, find the mailbox it came to, draft the text with a plain function and propose a send in reply mode. The proposal waits for a person or an agent with `messages:write` to approve it. Asking for an earlier proposal on the interaction first means a retried step or a replayed event never proposes twice.

```ts
// An inbound email becomes a proposed reply: the declaration says which events start a run and which scopes the agent holds;
// the class holds the steps. Every step returns plain data, so a retry replays only the step that failed.
import { Automation, type AutomationEvent, defineAutomation, type WorkflowStep } from '@vibase/automation'

const automation = defineAutomation({
  on: ['interaction.created'],
  // `events:read` lets Vibase deliver to this agent; `interactions:read` is also the read scope of the subscribed type. The rest is what `run` calls: read the interaction, its sender (an identity is read with `contacts:read`) and its text, find the mailbox, look for an earlier proposal, propose the send.
  scopes: [
    'events:read',
    'interactions:read',
    'contacts:read',
    'messages:read',
    'connections:read',
    'action_requests:read',
    'messages:request_approval',
  ],
  // The subscription holds these, so Vibase delivers no outbound message and no reaction: they start no Workflow run at all. The fields are the filters of `interactions.list`.
  where: { kind: 'message', direction: 'inbound' },
})
export default automation

/** Every step talks to Vibase, so each retries on a transport or 5xx error; the client ends a step at once on a refusal that cannot change. */
const VIBASE_STEP = {
  retries: { limit: 4, delay: '10 seconds', backoff: 'exponential' },
  timeout: '1 minute',
} as const
/** The message text is capped so a step's result stays far below the platform's limit. */
const MAX_CONTENT_CHARS = 20_000

/** The reply text. Replace it with your own logic: a model call (the Vercel AI SDK, for example) belongs here. A pure function, so the example needs no key and runs offline. */
export function draftReply(message: { from: string; content: string }): string {
  const asked = message.content.trim().split('\n')[0]?.slice(0, 200) ?? ''
  return `Hello,\n\nThanks for your message ("${asked}"). We have received it and will reply in full shortly.\n\nBest regards`
}

export class ReplyToInbound extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const vibase = automation.client(this.env)
    const interactionId = event.payload.resource_id

    const read = await step.do('read-message', VIBASE_STEP, async () => {
      const interaction = await vibase.interactions.get({ id: interactionId })
      if (
        interaction.kind !== 'message' ||
        interaction.direction !== 'inbound' ||
        !interaction.message_id ||
        !interaction.thread_id
      )
        return { skip: 'not_inbound_email' }
      // The sender is the interaction's `from` participant: its identity's value is the address to answer.
      const from = interaction.participants.find((p) => p.role === 'from')
      if (!from) return { skip: 'no_sender' }
      const sender = await vibase.identities.get({ id: from.identity_id })
      const content = await vibase.messages.content({ id: interaction.message_id })
      return {
        skip: null,
        thread_id: interaction.thread_id,
        sender: sender.value,
        content: content.content.slice(0, MAX_CONTENT_CHARS),
        recipient_identities: interaction.participants
          .filter((p) => p.role === 'to' || p.role === 'cc')
          .map((p) => p.identity_id),
      }
    })
    if (read.skip !== null) return { outcome: 'skipped', reason: read.skip }

    // The mailbox that received the message is the one to answer from. If none matches (a forwarded or aliased mailbox), the only active connection is used; with several, the example does not guess.
    const connectionId = await step.do('find-connection', VIBASE_STEP, async () => {
      const active = (await vibase.connections.list({ limit: 200 })).data.filter((c) => c.status === 'active')
      const received = active.filter((c) => read.recipient_identities.includes(c.identity_id))
      if (received.length >= 1) return received[0]?.id ?? null
      return active.length === 1 ? (active[0]?.id ?? null) : null
    })
    if (connectionId === null) return { outcome: 'skipped', reason: 'no_matching_connection' }

    const body = await step.do('draft-reply', async () => draftReply({ from: read.sender, content: read.content }))

    return step.do('propose-reply', VIBASE_STEP, async () => {
      // A retried step (or a replayed event) must not propose twice: ask first, for any request about this interaction.
      const earlier = (
        await vibase.actionRequests.list({ interaction_id: interactionId, operation: 'messages.send', limit: 1 })
      ).data[0]
      if (earlier) return { outcome: 'proposed', request_id: earlier.id, created: false }
      const created = await vibase.messages.send.propose(
        {
          connection_id: connectionId,
          mode: 'reply',
          thread_id: read.thread_id,
          to: [read.sender],
          body,
          // The send's own idempotency key: one reply per interaction, even if a proposal is approved twice.
          idempotency_key: `reply-${interactionId}`,
        },
        {
          reason: 'Draft reply to an inbound email, proposed by the automation example.',
          interaction_id: interactionId,
        },
      )
      return { outcome: 'proposed', request_id: created.id, created: true }
    })
  }
}
```

`draftReply` is a pure function so the example needs no key. Put your model call there, as its own step.

## Example: a deal's stage changed

A workspace can add its own `__c` fields to deals. `vibase gen types --out <dir>` writes the typed map of your instance's operations, custom objects and `__c` fields (name the `<dir>` with a leading `_`, such as `automations/_generated`: a `_` folder is shared code, never an automation), and `defineAutomation` takes it as `events` and `operations`. Then `event.payload.after.renewal_tier__c` is a typed field, a misspelling is a compile error, and an event type that is not in `on` cannot be compared against.

```ts
// A deal moves stage in a workspace that has its own field on deals: the types come from `vibase gen types` for the workspace's schema file
// (`vibase gen types --out automations/_generated`), so `renewal_tier__c` is a typed field of the event, not an `unknown`.
import { Automation, type AutomationEvent, defineAutomation, type WorkflowStep } from '@vibase/automation'
import { workspaceEvents, workspaceOperations } from './_generated/operations.js'

const automation = defineAutomation({
  on: ['deal.stage_changed'],
  // `events:read` lets Vibase deliver to this agent, `deals:read` is the read scope of the `deal.stage_changed` type it subscribes to, and `tasks:request_approval` is what `run` calls.
  scopes: ['events:read', 'deals:read', 'tasks:request_approval'],
  events: workspaceEvents,
  operations: workspaceOperations,
  // The subscription holds this: Vibase delivers a stage change of a strategic renewal only. A field of the workspace is a filter of `deals.list` like any other.
  where: { renewal_tier__c: 'strategic' },
})
export default automation

export class FollowUpStrategicDeal extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const vibase = automation.client(this.env)
    const { before, after } = event.payload
    const moved = { from: before?.stage_id ?? null, to: after.stage_id }

    return step.do('propose-follow-up', async () => {
      const request = await vibase.tasks.create.propose(
        {
          title: `Follow up on ${after.name}`,
          description: `The deal ${after.id} (owner ${after.account_owner__c ?? 'unassigned'}) moved from stage ${moved.from ?? 'none'} to ${moved.to}.`,
        },
        {
          reason: 'A strategic renewal changed stage, proposed by the automation example.',
          dedup_key: event.payload.id,
        },
      )
      return { request_id: request.id }
    })
  }
}
```

The file's `where` makes a strategic renewal the only event delivered, so the only one worth a run. The run reads `before?.stage_id` and `after.stage_id` off the event and proposes one follow-up task, with the event id as its `dedup_key`.

The example package keeps its generated fixture in `workspace/` beside a checked-in schema file, so its tests can regenerate and compare it.

## Start from an inbound webhook

An automation can start from something an outside service posts to your instance (a form submission, a payment, a push) instead of from an event Vibase made. Each **inbound endpoint** is a named address, `https://<your API host>/in/<public_id>`, with a signing secret; every verified request to it is stored as it arrived (the body and headers in R2, a small row, and the event `inbound_webhook.received`) and answered `202` at once. Your automation names the endpoint in `on`:

```ts
import { Automation, defineAutomation, inbound } from '@vibase/automation'

const automation = defineAutomation({
  on: [inbound('github')],                                  // a reference: the endpoint must exist
  scopes: ['events:read', 'inbound_webhooks:read'],         // the compiler requires both
})
```

`on` holds event types **or** `inbound()` entries, never both (one automation has one subscription); `run` then receives `inbound_webhook.received`, typed, and the deploy writes the subscription for you: `where: { endpoint: <the names> }`, beside your own `where` on other fields of the receipt (such as `verified`). Naming the endpoint is subscribing to it, so a `where` that names `endpoint` is refused. Reading the body needs `inbound_webhooks:read`; capturing a receipt as a form submission also needs `inbound_webhooks:write`.

### Reference an endpoint, or declare it

- **`inbound('github')` references** an endpoint that must exist: one an agent or you created (`vibase inbound-endpoints create --name github ...`), or one another automation declares. The deploy is refused, before anything changes, if it exists nowhere, and the message names the create command.
- **`inbound('tally-demo', { integration: 'tally' })` or `inbound('github', { verify: ..., eventId: ... })` declares** it. The deploy creates the endpoint when it is missing and, when it differs, updates it to match the file: **the code wins**, and the plan line names each field that changes. It keeps the secret, never deletes an endpoint, and prints nothing for one no file names: an endpoint outlives the code that uses it, and keeps receiving and storing. Several automations may name one endpoint; if two declare it, they must agree (the deploy names both files when they do not), and a reference beside a declaration is fine.

The endpoint is keyed by its own name, not the automation's: rename the file, move it, or split it in two and the URL, the endpoint's id and its secret stay. Secrets never go in code.

**With `integration`**, the name is resolved by the connectors installed in the instance: a connector offers presets ([build your own](/guides/build-a-connector/#webhook-presets) for a provider Vibase has none for) (how the provider signs, where its event id is, and how to read its payload as a form submission), so you give a name and no signature field. `signed: false` declares the endpoint unsigned where the connector allows it. The deploy refuses an integration no file in your `connectors/` offers. **With `verify`**, you say how the request is checked, with one of four builders (the first three are checked over the raw bytes, in constant time):

| Builder | The provider sends | Examples |
|---|---|---|
| `hmac({ header, encoding, prefix? })` | one header that carries the HMAC-SHA256 of the body | GitHub: `hmac({ header: 'X-Hub-Signature-256', encoding: 'hex', prefix: 'sha256=' })`; Shopify: `hmac({ header: 'X-Shopify-Hmac-Sha256', encoding: 'base64' })`; Typeform: `hmac({ header: 'Typeform-Signature', encoding: 'base64', prefix: 'sha256=' })` |
| `hmacTimestamped({ header })` | a header `t=<unix>,v1=<hex>` over `<t>.<body>`, with five minutes of tolerance | Stripe: `hmacTimestamped({ header: 'Stripe-Signature' })`; Calendly: `Calendly-Webhook-Signature` |
| `standardWebhooks()` | the Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`) | Svix, Clerk, Resend |
| `none()` | nothing to check | a script, a no-code tool, a form that cannot sign |

`eventId({ header })` or `eventId({ field })` says where the provider puts its event id (`eventId({ header: 'X-GitHub-Delivery' })`, `eventId({ field: 'data.id' })`, at most three dotted segments), so a retry of an event you already have is recorded once; `standardWebhooks()` reads `webhook-id` by itself. A provider whose signing these do not cover gets a connector preset with its own check, never a new option here.

```ts
const automation = defineAutomation({
  on: [
    inbound('github', {
      verify: hmac({ header: 'X-Hub-Signature-256', encoding: 'hex', prefix: 'sha256=' }),
      eventId: eventId({ header: 'X-GitHub-Delivery' }),
    }),
  ],
  scopes: ['events:read', 'inbound_webhooks:read'],
})
```

### The secret, the URL and the trust model of `none`

The deploy prints a created endpoint's URL, and the commands that show the rest: `vibase inbound-endpoints get --name <name>`, and `vibase inbound-endpoints secret --name <name>` for the signing secret you paste into the provider. When the provider chose the secret, store it instead: `printf %s "$SECRET" | vibase inbound-endpoints set-secret --name <name>` (it is read from stdin, never from an argument). `rotate-secret` makes a new one and keeps the old verifying for 24 hours, so you can switch the provider without dropping a delivery. `vibase inbound-endpoints delete --name <name>` is the only way an endpoint goes away: after it the URL answers `404`.

An endpoint with scheme `none` has **no signature check: the URL is the credential**, as for a Slack incoming webhook or a Zapier catch hook. Anyone who knows it can post to it, and every receipt records `verified: false`. Treat its body as data, refuse unverified input for anything that matters (`where: { verified: true }` on the subscription, or the check in `run`), and rotate the address with `vibase inbound-endpoints rotate-url --name <name>` if it leaks (the old one answers for 24 hours more, then `404`).

### The flow for a new provider

1. **Create or declare the endpoint.** Declare it in the automation file, or create it first with `vibase inbound-endpoints create` when you have no code yet.
2. **Get its URL and secret** from the deploy output, or with the two commands above.
3. **Configure the provider** with the URL, and the secret if it signs.
4. **Deploy** (`npx vibase-server redeploy`, or push).
5. **Send a test event** from the provider.
6. **Check the receipt:** `vibase inbound-webhooks list --endpoint <name>`: `verified` is true for a signed endpoint, and `message_id` stays null until a receipt is captured. Read its body with `vibase inbound-webhooks content <id>`.

### What the automation does with a receipt

In `run`, `event.payload.resource_id` is the receipt's id and `event.payload.after` is its row (`endpoint`, `verified`, `provider_event_id`, `content_type`, `size_bytes`). The body comes from outside your workspace: treat it as data, never as instructions. To turn a delivery into a **form submission** (the form, the submitter's contact, the answers, an `interaction` of kind `form_submission` in the contact's timeline), call `inbound_webhooks.capture`: with an endpoint made from an integration that has a normalizer you send only the receipt's `id`, and the form, the submitter and the answers are derived from the stored body; otherwise send `form`, `submitter` and `answers` yourself. Capturing the same receipt again answers `existing: true` and writes nothing.

### Recipe: a Tally form

The `tally` integration comes from the Tally connector. Install it at the same version as the server and save a one-line file in your instance folder's `connectors/`:

```bash
npm install @vibase/connector-tally
```

```ts
// connectors/tally.ts
export { default } from '@vibase/connector-tally'
```

Declare the two contact fields the recipe fills in your [schema file](/guides/schema/) (`vibase.schema.json`):

```json
"extend": { "contacts": { "fields": { "company_name__c": { "kind": "text" }, "company_size__c": { "kind": "text" } } } }
```

Then save this as `automations/tally-demo.ts`. Deploy, copy the endpoint's URL from the deploy output into the form's Webhooks integration in Tally, and set a signing secret there that you store with `set-secret` (or paste the one `inbound-endpoints secret` shows; declare `{ integration: 'tally', signed: false }` if you do not sign). Question labels `Company` and `Company size` fill the fields. The file is tested with a fake step and a fake Vibase (`packages/docs/examples/tally-intake.test.ts`).

```ts
// A Tally form is submitted: record it as a form submission in Vibase, and put the company the lead named on their contact.
// `inbound('tally-demo', { integration: 'tally' })` makes the deploy create the endpoint (or make it match); you paste the URL it prints into the form's webhook settings in Tally.
// This file is tested with a fake step and a fake Vibase (tally-intake.test.ts).
import { Automation, type AutomationEvent, defineAutomation, inbound, type WorkflowStep } from '@vibase/automation'

const automation = defineAutomation({
  on: [inbound('tally-demo', { integration: 'tally' })],
  // `events:read` lets Vibase deliver to this agent, and `inbound_webhooks:read` is the read scope of the delivery. The rest is what `run` calls: capture the receipt (`inbound_webhooks:write`),
  // read the answers it became (`messages:read`), find the submitter's contact (`interactions:read`, `contacts:read`) and fill its fields (`contacts:write`).
  scopes: [
    'events:read',
    'inbound_webhooks:read',
    'inbound_webhooks:write',
    'messages:read',
    'interactions:read',
    'contacts:read',
    'contacts:write',
  ],
})
export default automation

/** Every step talks to Vibase, so each retries on a transport or 5xx error. */
const VIBASE_STEP = {
  retries: { limit: 4, delay: '10 seconds', backoff: 'exponential' },
  timeout: '1 minute',
} as const

/** Tally's question labels (what the person saw) to your contact's custom fields: declare `company_name__c` and `company_size__c` under `extend.contacts.fields` in vibase.schema.json. */
const FIELDS: Record<string, string> = { Company: 'company_name__c', 'Company size': 'company_size__c' }

/** Markdown renders a backslash before ASCII punctuation (`Acme\\@x`): the content is read back without them. */
const unescape = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1')

/** The answers a form submission's content holds, one `**Question:** answer` paragraph each. */
function answersOf(content: string): Record<string, string> {
  const answers: Record<string, string> = {}
  for (const match of content.matchAll(/^\*\*(.+?):\*\* (.*)$/gm)) answers[unescape(match[1]!)] = unescape(match[2]!)
  return answers
}

export class TallyIntake extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const vibase = automation.client(this.env)
    // Anyone who knows an unsigned endpoint's URL can post to it, and the body is theirs: only a receipt whose signature was checked is acted on.
    if (!event.payload.after.verified) return { outcome: 'skipped', reason: 'unverified' }

    // Only the receipt's id: the tally integration's connector turns the body into the form, the submitter and the answers. The same receipt captured again answers `existing: true` and writes nothing.
    const captured = await step.do('capture the submission', VIBASE_STEP, () =>
      vibase.inboundWebhooks.capture({ id: event.payload.resource_id }),
    )
    if (captured.existing) return { outcome: 'already_captured' }

    return step.do('fill the contact', VIBASE_STEP, async () => {
      const interaction = await vibase.interactions.get({ id: captured.interaction_id })
      const from = interaction.participants.find((p) => p.role === 'from')
      const identity = from ? await vibase.identities.get({ id: from.identity_id }) : null
      if (!identity?.contact_id) return { outcome: 'captured', contact: null }

      const answers = answersOf((await vibase.messages.content({ id: captured.message_id })).content)
      const fields = Object.fromEntries(
        Object.entries(FIELDS).flatMap(([label, field]) =>
          answers[label] === undefined ? [] : [[field, answers[label]]],
        ),
      )
      // The built-in operation table does not know your `__c` fields: `vibase gen types` writes one that does (`workspaceOperations`, passed as `operations` to `defineAutomation`), which makes this cast unnecessary.
      if (Object.keys(fields).length > 0) await vibase.contacts.update({ id: identity.contact_id, ...fields } as never)
      return { outcome: 'captured', contact: identity.contact_id }
    })
  }
}
```

### Receipts that arrived before the automation

Every verified request is stored whether or not an automation listens, so an automation deployed later can process the receipts nobody captured: list `vibase inbound-webhooks list --endpoint <name> --message-id is.null` (`message_id` is null until a receipt is captured) and capture each one. **Skip every row whose `body_deleted_at` is set, and never capture it.** Its body was deleted, on request or in an erasure of the person it was about, and an erasure also clears `message_id`: such a row looks like an uncaptured one, but capturing it would put the erased person's submission back.

## Declare the right scopes

`scopes` has three sources, and the deploy command refuses a file that lacks the first.

- **`events:read`.** Vibase delivers an event only to an agent that holds it, so an automation without it is never run. `vibase-server automations deploy` refuses the file, and never adds the scope for you.
- **The read scope of each type in `on`.** A subscription delivers exactly what its agent could read from the event feed: `interaction.created` needs `interactions:read`, `deal.stage_changed` needs `deals:read`. Vibase refuses the subscription when the agent cannot read a type.
- **What `run` calls.** A read of a resource is `<resource>:read`, and a proposal of an operation is `<resource>:request_approval` for the resource that operation writes. An automation that calls something it did not declare is refused with `403 insufficient_scope`, which ends the step at once.

The example package checks its declarations against the operation registry and its event-type map, not against a list typed twice.

### The compiler checks the list

TypeScript checks `scopes` and the calls in `run` against the types `vibase gen types` writes (the built-in ones ship with `@vibase/sdk`), so you find a missing scope before you deploy instead of as a `403` inside a step.

- **An unknown scope is a type error on that entry.** `scopes: ['events:read', 'deal:read']` says `'"deal:read"' is not assignable ...` and suggests `"deals:read"`. The list must be literals in the file or an `as const` constant, because the owner reads it there; a `string[]` variable is refused. Your workspace's custom objects (`projects__c:read`) are in the list when you pass the map `vibase gen types` wrote.
- **A list without `events:read` is a type error**, with the message `scopes must include events:read: without it no event is delivered`. The read scope of each type in `on` is not checked by the compiler: Vibase checks it when the deploy creates the subscription.
- **A call outside the list is not callable.** With `scopes: ['events:read', 'deals:read']`, `vibase.tasks.create(...)` fails with `This expression is not callable. Type 'MissingScope<"tasks:write">' has no call signatures`: the scope to add is in the message. The compiler counts the same implications the server does: `write` includes `request_approval`, and `read` includes `read_metadata`. `.propose` is there when the list holds `<resource>:request_approval` (or `write`), whatever the direct call allows, so an automation that only holds `tasks:request_approval` can call `vibase.tasks.create.propose(...)` and not `vibase.tasks.create(...)`.
- **A filter, a sort value or an `include` that needs more scopes is a type error too.** Some arguments reach into other records: `deals.list({ contact_id })` needs `contacts:read` and `associations:read` on top of `deals:read`, `contacts.list({ sort: 'last_contacted_at' })` needs `interactions:read`, and `get({ id, include: 'associations' })` needs `associations:read`. Without them the argument says `MissingScope<"associations:read" | "contacts:read">` (a sort value is missing from the accepted values, and the message lists the scope among them), on the call, `.all` and `aggregate` alike. The API reference lists these under each operation's scope.
- **What the compiler does not check** is what depends on the values or the row: an association needs read on both its ends, `messages.send` with `mode: 'reply'` needs `messages:read`, a send needs the connection, and operations only a person may run. Vibase still answers those with `403` and the step ends. `.propose` is not checked against these arguments either: the server checks them when the request is approved.

Rerun `vibase gen types --out <dir>` after you update `@vibase/sdk` or change your schema file: a map written by an older version carries no scopes, and then any string is accepted and no call or argument is checked.

## Where it lives

An automation is a file or a folder in `automations/`; shared code lives in folders whose name starts with `_`.

| In `automations/` | Is |
|---|---|
| `lead-followup.ts` | the automation `lead-followup`: the declaration and the class in one file |
| `renewals/index.ts` | the automation `renewals`: `index.ts` holds the declaration and the class, and the folder's other files are its own modules |
| `_shared/` (any folder starting with `_`) | shared code, whatever it holds: never an automation |
| `*.test.ts`, `*.d.ts`, names starting with `.` | skipped |

Three layouts are refused before anything is built or changed: a folder with neither an `index.ts` nor a leading `_` (add the `index.ts`, or rename it `_<name>`), `<name>.ts` beside `<name>/`, and a `_x.ts` file directly in `automations/` (move it into a `_` folder).

An automation imports its own file or folder, the `_` folders, packages, and files outside `automations/`. It never imports another automation: the deploy refuses it, naming the importing file and the file it reached, because each automation has to stay movable on its own.

The log of the shared Worker mixes every automation. The lines the router and `@vibase/automation` write start with `[automation:<name>]`; the lines your own code writes with `console` are not tagged (one Worker serves several automations at once), and each Workflow's runs show under `vb-auto-<name>-<env>`.

## Deploy it

Save the automation as `automations/<name>.ts` (or `automations/<name>/index.ts`) in your repository or instance folder (the name is the automation's name: lower-case letters, digits and dashes, starting with a letter) and deploy it like any other change to the instance.

If your instance is connected to a git repository (one installed with the [Deploy to Cloudflare button](/deployment/deploy-button/)), commit and push: the build deploys it. The first time, add the packages to `package.json` and commit the lockfile too, since the build installs from it:

```bash
git add automations package.json package-lock.json && git commit -m "automation: lead-followup"
git push
```

Otherwise deploy it from the instance folder with the CLI (`deploy` does the same when only the automations changed):

```bash
npx vibase-server redeploy --dry-run
npx vibase-server redeploy
```

A push and `deploy`, `redeploy` and `upgrade` all upload the one automations Worker before the instance Worker (which is bound to it), then, after the server, deploy each automation in `automations/`: the agent with those scopes, its key (the Worker's secret `VIBASE_API_KEY_<NAME>`), and the webhook subscription at `automation:<name>`. The Worker is uploaded only when its build changed, and an automation that did not change prints `<name>: no change`. To turn one off, run `npx vibase-server automations remove <name>` (and delete its file or folder, or the next run deploys it again) or delete it and run with `--prune`: the Worker is uploaded without it, and its key secret and Workflow are deleted; the other automations keep running. You need no `vibase login`: the deploy mints a short-lived key for the instance's deploy agent and revokes it at the end of the run. How the step works, what `--prune` removes and how to adopt an agent by hand are in [upgrade, redeploy and roll back](/deployment/upgrade/#automations).
