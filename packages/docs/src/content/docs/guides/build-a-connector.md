---
title: Build a custom connector
description: Connect a provider Vibase does not know with one file - a channel that captures and sends through the host, or a webhook preset that verifies a provider's deliveries and reads them as form submissions - tested before you deploy.
---

A connector joins a provider Vibase does not know to your instance. It is one TypeScript file in your instance folder's `connectors/`, written with `@vibase/connector`, and it does one or both of two things:

| Kind | What it does | Declares | Example |
|---|---|---|---|
| **A channel** | Connects accounts at the provider (a helpdesk, a messaging service) and captures their messages or calendar events, and can send | `channels`, `capabilities`, `connect` and handlers | [the helpdesk example](#an-example) |
| **A webhook preset** | Tells Vibase how a provider signs its webhooks, where its event id is, and how to read a delivery as a form submission, so an [inbound endpoint](/guides/write-an-automation/#start-from-an-inbound-webhook) needs only the provider's name | `inbound` | [Tally](#install-a-published-connector), [the survey example](#webhook-presets) |

A preset is the lighter one: no connection, no OAuth, no handler. Write one when a form tool, a payment provider or any service that posts webhooks should land in your CRM, and write a channel when you need accounts, capture and send.

A connector is trusted code. Your instance bundles it into its own Worker on every deploy and it runs with the same access as Vibase itself, including your provider credentials. Official connectors are `@vibase/connector-<name>` packages published by Vibase. A community connector is code you wrote or code you reviewed: Vibase does not sandbox or vet it. The [sandbox](/guides/sandbox/) is the smallest official one.

```bash
npm install @vibase/connector
```

Install it at the same version as `@vibase/server-d1`: a deploy refuses a folder whose kit is at another version.

## The declaration

```ts
import { defineConnector, defineProvider } from '@vibase/connector'

const provider = defineProvider({ id: 'acme' })

export default defineConnector({
  id: 'acme-mail',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect: async ({ address, capabilities }) => ({ account_id: address, capabilities }),
  handle: async (event, host) => { /* capture, through the host */ },
})
```

- **`defineProvider`** names the provider (`id`), its settings (a secret the owner sets once) and an optional `ingress`, which checks a webhook and turns its body into events. The connectors of one provider share one provider object: put it in a `_` folder and import it from both.
- **`defineConnector`** names the connector (`id`, the same as its file name), the `channels` it carries (`email` and `calendar`) and its `capabilities` (`capture`, `send`, `bulk_send`, `delivery_events`), and holds the handlers. `connect` is required: `connections.create` asks it to connect an address and it answers the account, or `{ refused: { code, message } }`.
- A connector that can `send` needs a `send` handler. One that can `capture` needs `inject` or `handle`, or nothing could capture.
- A connector that only contributes [webhook presets](#webhook-presets) declares `inbound` instead of `channels`, `capabilities` and `connect`. A deploy refuses a connector with neither `connect` nor `inbound`.

## Where it lives

Save it as `connectors/<id>.ts` in your instance folder, or as `connectors/<id>/index.ts` for a connector in several files. The file name is the connector's id: lower case letters, digits and `-`, starting with a letter, at most 32 characters (`Bad.ts` is refused, naming the file). Code shared between connectors goes in a folder that starts with `_`.

### Install a published connector

To install a published connector, install its package at the same version as the server, and one line is the whole file:

```ts
// connectors/sandbox.ts
export { default } from '@vibase/connector-sandbox'
```

The official ones are `@vibase/connector-sandbox` (a fake mailbox, see [the sandbox](/guides/sandbox/)) and `@vibase/connector-tally` (the `tally` webhook preset, used in [the Tally recipe](/guides/write-an-automation/#recipe-a-tally-form)).

Commit and deploy as usual. The deploy reads every connector before it changes anything and refuses the folder, naming the file, for a bad declaration, a duplicate id, a built-in name (`google`, `gmail`, `form`), a Workflow key or tick that does not follow the rules below, two connectors that claim the same events, or two connectors that offer the same integration name. `vibase schema get` lists the installed connectors and the integrations each offers.

## Webhook presets

A preset is one entry of `inbound`, keyed by its **integration name** (a lower-case letter, then lower-case letters, digits and `-`, at most 40 characters). An inbound endpoint created with `integration: '<name>'` takes the preset's signature check and event id, so whoever creates it gives a name and no signature fields:

```ts
import { defineConnector, defineProvider } from '@vibase/connector'

export default defineConnector({
  id: 'survey',
  provider: defineProvider({ id: 'survey' }),
  inbound: {
    survey: { verify, event_id: { field: 'response_id' }, normalize },
  },
})
```

- **`verify`** is how a delivery is checked, in one of two forms:
  - **A built-in scheme, as data**: `{ scheme: 'hmac', signature_header, signature_encoding: 'hex' | 'base64', signature_prefix? }`, `{ scheme: 'hmac_timestamped', signature_header }` (Stripe style) or `{ scheme: 'standard_webhooks' }`. Vibase copies it into each endpoint made from the preset, so the endpoint keeps verifying if you remove the connector.
  - **A callback**, `async ({ body, headers, secrets }) => boolean`, for a provider no scheme covers. It gets the raw bytes as received (never re-serialise the JSON), the request's headers, and the endpoint's secrets: the current one, then the previous one for 24 hours after a rotation. It has one second: `false`, a throw or a timeout fails the check (`401 invalid_signature`). Compare with the kit's `timingSafeEqual`, never `===`; `hmac(algorithm, key, data, encoding)` signs with SHA-256 or SHA-1 in hex or base64. An endpoint with a callback answers `503 integration_unavailable` while its connector is not installed.
- **`event_id`** says where the provider puts its event id, as data (`{ header: 'X-Event-Id' }` or `{ field: 'data.id' }`), so a retried delivery is answered as a duplicate before any of your code runs.
- **`unsigned: true`** allows an endpoint of this integration to be created with `signed: false`, for a provider where signing is optional. Its receipts are stored with `verified: false`.
- **`normalize(delivery)`** turns a stored delivery (`content_type`, `headers`, `body`, and `json` or `form` when it parses) into `{ form?, submitter?: { email?, phone?, name? }, answers: [{ name, value }] }`. `inbound_webhooks.capture` with only the receipt's id calls it, and the delivery becomes a form submission: the form, the submitter's contact and an interaction in their timeline. Answers past the capture limits are cut (`truncated: true`); a throw is `422 normalize_failed`, so throw for a delivery that is not a submission.

### An example preset

A survey tool signs each webhook with the base64 HMAC-SHA1 of the body, which no built-in scheme covers, so the preset brings a callback. It is in the repository as `packages/docs/examples/survey-preset.ts`, with its tests.

```ts
// A connector that only contributes an inbound preset: a survey tool that signs its webhooks with HMAC-SHA1, which no built-in scheme covers, and posts each response as JSON. One file, `connectors/survey.ts` in an instance
// folder. The guide "Build a custom connector" walks through it.
import {
  defineConnector,
  defineProvider,
  hmac,
  timingSafeEqual,
  type FormAnswer,
  type InboundBody,
  type InboundVerifyCallback,
  type NormalizedSubmission,
} from '@vibase/connector'

const provider = defineProvider({ id: 'survey' })

/** `X-Survey-Signature` is the base64 HMAC-SHA1 of the raw body. Every secret is compared (the current one, then the previous one for 24 hours after a change), in constant time. */
const verify: InboundVerifyCallback = async ({ body, headers, secrets }) => {
  const given = headers.get('x-survey-signature')
  if (given === null || given === '') return false
  let ok = false
  for (const secret of secrets) {
    if (!secret) continue
    if (timingSafeEqual(await hmac('SHA-1', secret, body, 'base64'), given)) ok = true
  }
  return ok
}

interface SurveyResponse {
  type?: unknown
  survey?: { title?: unknown }
  respondent?: { email?: unknown; name?: unknown }
  answers?: Array<{ question?: unknown; answer?: unknown }>
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

/** A stored delivery as a form submission: the survey's title, the respondent, and one answer per question. A throw is `422 normalize_failed` on the capture call. */
function normalize(delivery: InboundBody): NormalizedSubmission {
  const event = (delivery.json ?? JSON.parse(delivery.body)) as SurveyResponse
  if (event.type !== 'response.completed') throw new Error('only a completed response is a submission')
  const answers: FormAnswer[] = (event.answers ?? []).flatMap((a) => {
    const name = text(a.question)
    if (name === undefined) return []
    if (Array.isArray(a.answer)) return [{ name, value: a.answer.map(String) }]
    const value = text(a.answer)
    return value === undefined ? [] : [{ name, value }]
  })
  const email = text(event.respondent?.email)
  const name = text(event.respondent?.name)
  const form = text(event.survey?.title)
  return {
    ...(form !== undefined ? { form } : {}),
    ...(email !== undefined ? { submitter: { email, ...(name !== undefined ? { name } : {}) } } : {}),
    answers,
  }
}

export default defineConnector({
  id: 'survey',
  provider,
  // No channels, capabilities or connect: this connector has no connection. It names one integration, `survey`.
  inbound: {
    survey: { verify, event_id: { field: 'response_id' }, normalize },
  },
})
```

Test a preset as plain functions: call `verify` with a body you signed with `hmac` and the secrets, and `normalize` with a delivery, as `survey-preset.test.ts` does.

### Use it

Save it as `connectors/survey.ts` and deploy. Then create an endpoint from it, with the CLI or in an automation file:

```bash
vibase inbound-endpoints create --data '{"name":"onboarding-survey","integration":"survey"}'
vibase inbound-endpoints get --name onboarding-survey      # the URL to paste into the provider
vibase inbound-endpoints secret --name onboarding-survey   # the signing secret, or store theirs with set-secret
```

```ts
// automations/onboarding-survey.ts
on: [inbound('onboarding-survey', { integration: 'survey' })],
```

An automation that names the integration makes the deploy create the endpoint, and its `run` captures each receipt with `vibase.inboundWebhooks.capture({ id: event.payload.resource_id })`. [Write an automation](/guides/write-an-automation/#start-from-an-inbound-webhook) has the full flow and the Tally recipe.

## The claim

`receives` says which of the provider's events reach this connector. Every `where` key is a dotted path into the event, with the values it accepts:

```ts
receives: { where: { kind: ['ticket.created'] } }
```

No `where` accepts every event of the provider; no `receives` accepts none. Two connectors of one provider must not accept the same event: the deploy refuses them unless some key they both name has disjoint values. An event nobody claims is answered `200` and ignored.

## The host

Every handler (`handle`, `send`, `reconcile`, `inject`, a Workflow's `run`, a tick's `run`) is given a host bound to the connector. It acts only on this connector's connections and refuses any other by name; it is not a way into the public API.

- `host.connections()` lists your connections (`id`, `capabilities`, `address`). `host.setStatus(id, 'active' | 'reauth_required' | 'suspended', reason?)` changes one.
- `host.capture(id, messages)` writes at most 25 messages per call through Vibase's own capture, as the connection's owner. The connection must be `active` and hold `capture`. It answers `{ captured, existing, skipped }`; a message captured before counts as `existing`, so a provider's retry is safe.
- `host.captureEvents(id, events)` writes at most 25 calendar events per call through the capture Google Calendar uses (a connector that carries `calendar`; a new event passes the connection's calendar capture settings, and an address never creates a contact). It answers `{ created, updated, unchanged, skipped, failed }`.
- `host.settings()` reads the owner's settings of your provider. `host.credentials(id)` and `host.storeCredential(id, credential)` read and keep a connection's credential, sealed at rest.
- `host.workflow(name)` is the binding of a Workflow this connector declared.

A refusal is a `ConnectorHostError` with a code: `connection_not_found`, `connection_not_owned`, `connection_not_active`, `capability_missing`, `too_many_messages`, `invalid_message`, `invalid_status`, `invalid_credential`, `workflow_unknown`, `workflow_unavailable`.

## Workflows and ticks

A connector can bring Workflows and a schedule. Both run on Cloudflare, and neither needs a line in your configuration: the deploy binds and names them.

```ts
class Backfill {
  async run(event, step, host) {
    // the host is bound to this connector; do the work in step.do and return plain data
    await step.do('capture', () => host.capture(connection, messages))
  }
}

export default defineConnector({
  // ...
  workflows: { backfill: Backfill },
  tick: {
    every_minutes: 15,
    run: async (host) => { /* start a Workflow run, then return */ },
  },
})
```

- **A Workflow is a plain class** with `run(event, step, host)`. Do the work in `step.do` and return plain data from each step: Cloudflare replays a Workflow from its last finished step, and a step's result must be plain data, not a class instance. Core constructs it with the Workflow's own `ctx` and `env` and gives `run` the host bound to your connector as the third argument. Each key of `workflows` follows the connector id rule; the class's name is what the Worker exports, and it must be unique across your connectors. Your Cloudflare account gets one Workflow named `vb-<connector id>-<key>-<env>`, at most 64 characters (a longer name is refused at deploy). The plan before a deploy lists each Workflow with whether it is new or already bound. A removed connector's Workflow stays in your account, idle, and the plan names it; deleting it is your step. A Workflow run that fails is logged by connector id, Workflow key and error class, never the message.
- **`host.workflow(name)`** answers that Workflow's binding: `create({ id?, params? })` starts a run and `get(id)` finds one. It refuses a name you did not declare with `workflow_unknown`.
- **A tick** adds no cron trigger. Vibase's own per-minute tick calls `run(host)` when the UTC minute since the epoch is a multiple of `every_minutes` (a whole number from 1 to 1440). A tick Cloudflare misses is not caught up.
- **A tick only dispatches.** It runs in the instance's shared tick, after Vibase's own work, under a deadline of 10 seconds for each connector's `run`. Start a Workflow run or queue a step and return; the work is the Workflow's. A tick that throws or overruns is logged by connector name and error class, and the next connector's tick still runs.

## Test it on the fake host

`createFakeHost` is the host with nothing behind it: you seed connections, settings and credentials, and it records what your connector did. It refuses what the real host refuses, with the same codes.

```ts
import { createFakeHost } from '@vibase/connector'
import { expect, it } from 'vitest'
import connector from './helpdesk.js'

it('captures a ticket on the connection it names', async () => {
  const host = createFakeHost({
    connections: [{ id: 'c1', capabilities: ['capture'], address: 'support@acme.test' }],
    workflows: ['backfill'],
  })
  await connector.handle!({ kind: 'ticket.created', id: 'T-1', connection: 'c1', from: 'ann@example.test' }, host)
  expect(host.recorded.captures[0]?.connection_id).toBe('c1')
})
```

`host.recorded` holds `captures`, `statuses`, `storedCredentials` and `workflowCreations`. List the Workflow names your connector declares in `workflows` so that `host.workflow(name)` answers them.

## An example

This connector turns a helpdesk's `ticket.created` webhook into a captured message, and every 15 minutes starts one backfill Workflow run per connection. It is in the repository as `packages/docs/examples/helpdesk.ts`, with a test on the fake host.

```ts
// A connector for a helpdesk that posts a webhook when a ticket is created: the ticket becomes an email message in Vibase. One file, `connectors/helpdesk.ts` in an instance folder. The guide "Build a custom connector" walks through it.
import { type CapturedMessage, type ConnectorHost, defineConnector, defineProvider } from '@vibase/connector'

interface Ticket {
  id: string
  subject?: string
  from: string
  body?: string
  /** The Vibase connection (a mailbox of yours at the helpdesk) the ticket belongs to. */
  connection?: string
}

/** The provider: its one secret setting and the webhook check. Several connectors of one provider share this object. */
const provider = defineProvider({
  id: 'helpdesk',
  settings: [{ name: 'webhook_secret', secret: true, required: true }],
  // The request reaches `/connectors/helpdesk/...` with no Vibase sign-in: this check is its credential.
  ingress: async (request, settings) => {
    if (request.headers.get('x-helpdesk-secret') !== settings.webhook_secret)
      return { refused: { status: 401, code: 'bad_signature', message: 'the secret does not match' } }
    return { events: ((await request.json()) as { events: Array<Record<string, unknown>> }).events }
  },
})

/** A ticket as the plain data core captures: the sender writes to the connection's address. */
function toMessage(ticket: Ticket, address: string): CapturedMessage {
  const text = ticket.body ?? ''
  return {
    provider_message_id: ticket.id,
    provider_thread_id: ticket.id,
    external_id: `<${ticket.id}@helpdesk.invalid>`,
    in_reply_to: null,
    thread_hints: [],
    occurred_at: new Date().toISOString(),
    subject: ticket.subject ?? null,
    participants: [
      { kind: 'email', value: ticket.from, role: 'from' },
      { kind: 'email', value: address, role: 'to' },
    ],
    sent_by_connection: false,
    text,
    attachments: [],
    original: {
      bytes: new TextEncoder().encode(JSON.stringify(ticket)),
      ext: 'json',
      content_type: 'application/json',
    },
  }
}

/** The addresses of this connector's connections, by id. */
async function addresses(host: ConnectorHost): Promise<Map<string, string>> {
  return new Map((await host.connections()).map((c) => [c.id, c.address ?? 'helpdesk']))
}

/** What a Workflow step does with the host: Cloudflare replays a Workflow from its last finished step, so the work goes in `step.do` and a step returns plain data. */
interface Step {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>
}

/** A Workflow: a plain class with `run(event, step, host)`. Core constructs it with the Workflow's own `ctx` and `env` and hands `run` the host bound to this connector. */
class Backfill {
  async run(event: { payload: { connection: string; tickets?: Ticket[] } }, step: Step, host: ConnectorHost) {
    const { connection, tickets = [] } = event.payload
    // Fetch the connection's tickets from the helpdesk here, in a step too (`host.settings()` and `host.credentials(connection)` hold what you need); this example takes them in the parameters.
    const address = (await addresses(host)).get(connection) ?? 'helpdesk'
    for (let i = 0; i < tickets.length; i += 25) {
      // One step per capture call (at most 25 messages); it returns the plain `{ captured, existing, skipped }`.
      await step.do(`capture ${i / 25}`, () =>
        host.capture(
          connection,
          tickets.slice(i, i + 25).map((t) => toMessage(t, address)),
        ),
      )
    }
  }
}

export default defineConnector({
  id: 'helpdesk',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  // Only ticket.created events reach this connector; an event nobody claims is ignored.
  receives: { where: { kind: ['ticket.created'] } },
  connect: async ({ address, capabilities }) => ({ account_id: address, capabilities }),
  handle: async (event, host) => {
    const ticket = event as unknown as Ticket
    const connection = ticket.connection ?? ''
    await host.capture(connection, [toMessage(ticket, (await addresses(host)).get(connection) ?? 'helpdesk')])
  },
  workflows: { backfill: Backfill },
  // Every 15 minutes: the tick only dispatches. It starts one Workflow run per connection and returns; the work is the Workflow's.
  tick: {
    every_minutes: 15,
    run: async (host) => {
      const backfill = host.workflow('backfill')
      for (const connection of await host.connections())
        await backfill.create({ params: { connection: connection.id } })
    },
  },
})
```
