---
title: Build your own CRM in three prompts
date: 2026-12-22
author: Ori Ben
image: /blog/build-your-own-crm-in-three-prompts.jpg
imageAlt: "Build your own CRM in 3 prompts: the deal board an agent built for a small brand studio"
description: "Three prompts to an agent: a deal board, a page per deal with its emails, a Today list and a revenue bar, on an open source CRM backend."
draft: true
---

CRMs are built to fit every business, so the thing you use all day is five clicks deep, and the thing you need is on the next plan up. Building your own used to mean building a database, email sync, contact merging, permissions and an API before you got to the part that's actually yours.

So here's the experiment: build a CRM for a client in three prompts, with no code from me and no backend to build.

<iframe src="https://www.youtube-nocookie.com/embed/VIDEO_ID" title="Build your own CRM in three prompts" loading="lazy" style="width: 100%; aspect-ratio: 16 / 9; border: 0;" allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>

## The client

Natalia runs sales at Donatella, a three-person brand studio. Donatella is made up, and so is its inbox, but the shape is real: nine client conversations at different stages, a few meetings on the calendar, and one email from the print shop that isn't a client at all.

Underneath is [Vibase](https://vibase.ai), an open source CRM. It [deploys to your own Cloudflare account in one click](https://vibase.ai/get-started/), syncs the inbox, and keeps the contacts, the threads, the deals and the history. What it doesn't have is screens. Those are what we're building.

## Prompt 1: the brief

> My client is Donatella, a three-person brand studio. Build a CRM for Natalia, their sales lead: a kanban of their sales stages, a page per deal with its contacts, the full email thread, notes and tasks, a today list of tasks due and clients waiting on a reply, and a bar of revenue closed this quarter against a $75k target. Make a deal for every client conversation in the inbox, with the stage, amount and date read from the emails.

I didn't design a schema or name a single field. The agent (Claude Code here, but use your favorite) read the inbox, made a four-line plan and got to work. Two minutes and 38 seconds later:

- **A board** with the studio's own stages: Lead, Discovery, Proposal sent, Negotiation, Won and Lost.
- **Nine deals,** each read from its email thread: the amount, the stage, and for closed deals, the date. It left out the print shop, because that's a vendor.
- **A page per deal,** with its contacts, the full thread, notes and tasks.
- **A Today page:** tasks due, and the clients waiting on Natalia's reply.
- **The revenue bar:** $49,300 closed this quarter against $75,000. It knew that a deal won in September belongs to last quarter.

## Prompt 2: later that day

A client writes back. Natalia doesn't open her inbox; she asks:

> Anything new today?

Seventeen seconds later, the agent has read the new email: Pinecrest approved their $15,000 proposal. It moved the deal to Won, added a task to send the contract, and the bar jumped to 86% of target.

That's the point of building on a CRM rather than on a database: people and agents work on the same records, under the same rules. Natalia can drag a deal, add a task or save a note herself, and every change is recorded with who made it, Natalia or the agent.

## Prompt 3: a screen for the owner

> Now give the studio owner a single page: just the revenue bar and the deals over $10k.

Eleven seconds. The owner gets the numbers and nothing else, from the same data. The agent even asked whether lost deals belong on that list, which is exactly the question to ask.

## What I didn't build

No code from me, and no backend to maintain. Contact merging, mail and calendar sync, permissions, the change history and the API all come with Vibase. Your agent gets a CLI, MCP and skills from day one, and the apps it builds get a [typed SDK](https://docs.vibase.ai/guides/build-apps/). That's why this took three prompts and not three weeks.

That doesn't mean you can't shape it. Through your agent, you can define [your own data model](https://docs.vibase.ai/guides/schema/) and [automations](https://docs.vibase.ai/guides/write-an-automation/) in the backend: they're files in your repo, shipped with a push.

## Build yours

Start small and keep building on it. [Deploy Vibase to your Cloudflare account](https://vibase.ai/get-started/), point your agent at it, and give it your own brief. The [source is on GitHub](https://github.com/vibase-ai/crm).

What would you build next?
