// Type-level tests (API1094 group 2, D24), run by `pnpm -C packages/automation typecheck`. Each negative has a positive sibling.
import { Automation, type AutomationEvent, defineAutomation, inbound, type WorkflowStep } from './index.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

export const ok = defineAutomation({
  on: [inbound('tally-demo', { integration: 'tally' })],
  scopes: ['events:read', 'inbound_webhooks:read'],
})

// run receives inbound_webhook.received, typed.
export class Run extends Automation<typeof ok> {
  async run(event: AutomationEvent<typeof ok>, _step: WorkflowStep) {
    const type: 'inbound_webhook.received' = event.payload.type
    const endpoint: string = event.payload.after.endpoint
    const verified: boolean = event.payload.after.verified
    return { type, endpoint, verified }
  }
}
export type RunEvent = AutomationEvent<typeof ok>['payload']['type']
export const typed: Equals<RunEvent, 'inbound_webhook.received'> = true

export const withoutRead = defineAutomation({
  on: [inbound('tally-demo')],
  // @ts-expect-error an inbound automation reads the body: scopes must include inbound_webhooks:read
  scopes: ['events:read'],
})

export const withoutEventsRead = defineAutomation({
  on: [inbound('tally-demo')],
  // @ts-expect-error events:read is still required
  scopes: ['inbound_webhooks:read'],
})

export const mixed = defineAutomation({
  // @ts-expect-error event types and inbound() entries are not mixed in one on
  on: ['contact.created', inbound('a')],
  scopes: ['events:read', 'inbound_webhooks:read'],
})

export const mixedOtherOrder = defineAutomation({
  // @ts-expect-error event types and inbound() entries are not mixed in one on
  on: [inbound('a'), 'contact.created'],
  scopes: ['events:read', 'inbound_webhooks:read'],
})

// The positive sibling of the scope check: event types need no inbound scope.
export const plain = defineAutomation({ on: ['contact.created'], scopes: ['events:read'] })
