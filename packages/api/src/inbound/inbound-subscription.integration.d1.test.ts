import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { memoryObjectStore } from '../objects/store.js'
import { receiveOn } from '../test/receipts-kit.js'
import { openWebhookKit, type WebhookKit } from '../test/webhook-kit.js'

// [[API1094]] group 5 (D18): the subscription the deploy writes for an inbound automation, in the wire form, through the real `webhooks.create` on D1: the stored `where` is
// accepted and a receipt of another endpoint is not delivered.
describe('the deploy-written subscription over the real port (D18)', () => {
  let w: WebhookKit
  const objects = memoryObjectStore()
  beforeAll(async () => {
    w = await openWebhookKit()
  })
  afterAll(() => w.close())
  beforeEach(() => w.reset())

  const mk = async (name: string) => {
    const r = await w.call({ as: 'user', scopes: ['inbound_endpoints:write'] }, 'POST', '/meta/v1/inbound-endpoints', {
      name,
      scheme: 'none',
    })
    expect(r.status, r.text).toBe(201)
    return r.body.id as string
  }

  it('where endpoint eq.<name> is stored as written and delivers that endpoint only', async () => {
    const agent = await w.seedAgent(['events:read', 'inbound_webhooks:read'])
    const sub = await w.create(agent, {
      event_types: ['inbound_webhook.received'],
      where: { endpoint: ['eq.tally-demo'] },
    })
    expect(sub.where).toEqual({ endpoint: ['eq.tally-demo'] })
    const mine = await mk('tally-demo')
    const other = await mk('other')
    await receiveOn(w.e, objects, mine, { verified: true })
    await receiveOn(w.e, objects, other, { verified: true })
    await w.dispatch()
    const delivered = await w.deliveries(sub.id)
    expect(delivered).toHaveLength(1)
    const event = (await w.e.events()).find((x: any) => x.id === delivered[0]!.event_id)
    expect(event!.after).toMatchObject({ endpoint: 'tally-demo' })
  })

  it('where endpoint in.(a,b) with the automation’s own where beside it delivers both endpoints and skips a third', async () => {
    const agent = await w.seedAgent(['events:read', 'inbound_webhooks:read'])
    const sub = await w.create(agent, {
      event_types: ['inbound_webhook.received'],
      where: { endpoint: ['in.(a-hook,b-hook)'], verified: ['eq.true'] },
    })
    const a = await mk('a-hook')
    const b = await mk('b-hook')
    const c = await mk('c-hook')
    await receiveOn(w.e, objects, a, { verified: true })
    await receiveOn(w.e, objects, b, { verified: true })
    await receiveOn(w.e, objects, b, { verified: false })
    await receiveOn(w.e, objects, c, { verified: true })
    await w.dispatch()
    const delivered = await w.deliveries(sub.id)
    expect(delivered).toHaveLength(2)
  })
})
