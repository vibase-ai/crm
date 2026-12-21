# Vibase

**The CRM for builders and agents.**

Open source and headless. It runs in your own Cloudflare account, and your agents use it and build on it from the first prompt.

[![npm](https://img.shields.io/npm/v/@vibase/cli?label=%40vibase%2Fcli)](https://www.npmjs.com/package/@vibase/cli)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-docs.vibase.ai-blue)](https://docs.vibase.ai)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/vibase-ai/deploy-vibase-to-cloudflare)

Vibase is an open source CRM, a headless CRM for developers and their agents: your contacts, deals and email behind a CLI, an MCP
server and a REST API. Your coding agent doesn't only work in the CRM, it builds it, both ends. Frontend: dashboards, kanban boards,
a deal overview, or any other internal tool or custom front end you want, built on the typed SDK (`@vibase/sdk`).
Backend: custom objects, fields and automations are files in the instance's git
repository, shipped with a push or `vibase-server redeploy`.

![Claude Code on Vibase, a headless CRM for builders and agents: it counts this week's leads that didn't book a call, adds a Meeting booked stage, deploys an automation and builds a kanban board of the Sales pipeline](https://raw.githubusercontent.com/vibase-ai/crm/main/.github/readme/demo.gif)

*Claude Code finds this week's leads that didn't book a call, then builds a kanban board of the Sales pipeline: it
adds a "Meeting booked" stage, writes and deploys the automation that moves a lead there when they book, and builds the
board on `@vibase/sdk`. A booking then moves a card on its own.*

<sub>Demo data: the people are fictional; the companies are real. Nothing was sent.</sub>

## Deploy

The button above creates a Worker, two D1 databases (CRM and control) and an R2 bucket in your Cloudflare account. When it
finishes, open `https://<your-worker>.<your-subdomain>.workers.dev/app/setup` to claim your instance. From then on
the repository is the instance: commit and push to upgrade or change your schema. Prefer the command line? See
[Deploy with the CLI](https://docs.vibase.ai/deployment/self-hosting/).

## A CRM for agents: connect yours

**MCP.** Add your instance's `/mcp` URL to any remote MCP client with OAuth, then approve it in the browser. In Claude
Code:

```bash
claude mcp add --transport http vibase https://<your-instance>/mcp
```

**CLI** (`@vibase/cli`, Node 22 or newer). The commands are discovered from your instance, so `vibase --help` always
matches it.

```bash
npm install -g @vibase/cli
vibase login --server https://<your-instance>   # prints a URL and a code; approve in a browser
vibase me get                                   # who you are and what you may do
vibase contacts list --all --limit 100
```

**Skills.** Teach Claude Code, Codex or Cursor how to connect, do CRM work, change the schema and build apps on
Vibase.

```bash
npx skills add vibase-ai/crm
```

Each agent is its own account with its own audit trail. Agent accounts, API keys and device login:
[agents guide](https://docs.vibase.ai/guides/agents/).

## Your agent builds it

**Frontend.** Dashboards, kanban boards, a deal overview, or any other internal tool or custom front end call the
instance through `@vibase/sdk`, typed down to
your custom fields once you generate types from your schema. Pipeline value per stage, for a dashboard, is one call:

```ts
import { createClient } from '@vibase/sdk'

const vibase = createClient({ url: 'https://<your-instance>', auth: () => getToken() })
const perStage = await vibase.deals.aggregate({ group_by: ['stage_id', 'currency'], sum: 'amount_minor' })
```

Browser apps sign people in with a first-party OAuth client. The `vibase-build-app` skill teaches your agent this.
Guides: [SDK](https://docs.vibase.ai/guides/sdk/), [build apps](https://docs.vibase.ai/guides/build-apps/).

**Backend.** The data model is `vibase.schema.json`. Automations are TypeScript files in `automations/`. Your agent edits them like
any other code. A new field on contacts:

```json
{
  "version": 1,
  "extend": {
    "contacts": {
      "fields": {
        "tier__c": { "kind": "enum", "values": ["standard", "gold"], "default": "standard" }
      }
    }
  }
}
```

Then ship it. With the Deploy button's repository, commit and push: the build deploys it. From an instance folder:

```bash
npx vibase-server redeploy --dry-run   # the plan: add: contacts.tier__c
npx vibase-server redeploy
```

The field is then in the REST API, the CLI, the MCP tools and the OpenAPI document. An automation is one file that
declares which events start it and what its own agent may do, and runs on Cloudflare Workflows in your account. The
`vibase-schema` skill teaches your agent the schema file. Guides:
[custom objects and fields](https://docs.vibase.ai/guides/schema/),
[write an automation](https://docs.vibase.ai/guides/write-an-automation/).

## What makes it an agentic CRM

- **Agentic: hand your CRM work to your agent.** Claude, Codex or any agent works in Vibase through the CLI, MCP or
  the REST API: finding leads, logging calls, moving deals, drafting follow-ups. You decide what each agent may read,
  change, or only propose for your approval.
- **Connected: every channel, on the right contact.** Connect Gmail and Google Calendar, and every message and meeting
  lands on the right contact, threaded and ready for your agent. Forms, payment providers and any service that sends
  webhooks come in the same way.
- **Headless: vibe code the exact interface for your job.** There's no fixed UI to work around. Ask your agent for a
  pipeline kanban, a deal dashboard or an internal tool, and it builds one on the typed SDK, with sign-in included,
  against your own data.
- **Programmable: built around how you sell.** Add the objects and fields your GTM process needs, and automations that
  run on every new lead, reply or booking. Your agent writes both and ships them with one command, to your own
  Cloudflare account.

## The foundation every CRM needs, built in

Giving agents access to your customer data takes more than an API. Vibase ships the parts you'd otherwise have to
build yourself.

- **CRM semantics.** Contacts, companies, deals and pipelines that already know how CRMs work: one person across many
  email addresses, threads kept together, meetings matched to the right contact.
- **Audit trail.** Every change is recorded with who made it, whether that was you, a teammate or an agent, so you can
  always see what an agent did and when.
- **Permissions and approvals.** Each agent gets exactly the access it needs, and anything risky can wait for a person
  to approve it first.
- **Data protection.** Your data stays in your own Cloudflare account. Blocking senders, purging a mailbox and erasing
  a person are built in.
- **Agent identity.** Every agent has its own account and keys, signs in like a person does, and acts under limits
  you set, never with your login.

## Status

Alpha. We work to avoid breaking changes. Roadmap: more channels (WhatsApp, iMessage and others) and a deploy target
beyond Cloudflare.

## Docs, contributing, licence

- Docs: [docs.vibase.ai](https://docs.vibase.ai) (concepts, quickstart, guides, API reference).
- Contributor and agent guidance: [AGENTS.md](https://github.com/vibase-ai/crm/blob/main/AGENTS.md).
- [MIT](LICENSE).
