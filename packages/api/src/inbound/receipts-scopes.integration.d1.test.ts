import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDeployKit, type DeployKit } from '../test/deploy-kit.js'
import { openReceiptsKit, READ, READ_METADATA, WRITE, type ReceiptsKit } from '../test/receipts-kit.js'
import { receiveOn } from '../test/receipts-kit.js'
import { memoryObjectStore } from '../objects/store.js'
import { openWebhookKit, URL_OK, type WebhookKit } from '../test/webhook-kit.js'

// [[API1091]] group 4 (1091.2, D6, D12): the three scopes, what each reads, the deploy agent's refusal, and the events' reach (a subscription's conditions over `list`'s filters, API1032).
const PATH = '/api/v1/inbound-webhooks'
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]

describe('4. scopes and visibility', () => {
  let k: ReceiptsKit
  beforeAll(async () => {
    k = await openReceiptsKit()
  })
  afterAll(() => k.close())
  beforeEach(() => k.reset())

  it('read_metadata reads rows and events, but content answers 403; read reads both', async () => {
    const ep = await k.endpoint('github')
    const r = await k.receive(ep.id, { body: '{"a":1}' })
    expect((await k.owner('GET', PATH, undefined, READ_METADATA)).status).toBe(200)
    expect((await k.owner('GET', `${PATH}/${r.id}`, undefined, READ_METADATA)).status).toBe(200)
    const events = await k.owner('GET', '/api/v1/events', undefined, ['events:read', ...READ_METADATA])
    expect(events.body.data.map((x: any) => x.type)).toContain('inbound_webhook.received')
    expect(refusal(await k.owner('GET', `${PATH}/${r.id}/content`, undefined, READ_METADATA))).toEqual([
      403,
      'insufficient_scope',
    ])
    // read implies read_metadata: it lists and gets, and reads the body
    expect((await k.owner('GET', PATH, undefined, READ)).status).toBe(200)
    expect((await k.owner('GET', `${PATH}/${r.id}`, undefined, READ)).status).toBe(200)
    expect((await k.owner('GET', `${PATH}/${r.id}/content`, undefined, READ)).status).toBe(200)
    expect(
      (await k.owner('GET', '/api/v1/events', undefined, ['events:read', ...READ])).body.data.map((x: any) => x.type),
    ).toContain('inbound_webhook.received')
  })

  it('a caller with no receipt scope sees no rows and no events; write alone does not read', async () => {
    const ep = await k.endpoint('github')
    const r = await k.receive(ep.id)
    expect(refusal(await k.owner('GET', PATH, undefined, ['contacts:read']))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await k.owner('GET', `${PATH}/${r.id}`, undefined, WRITE))).toEqual([403, 'insufficient_scope'])
    const events = await k.owner('GET', '/api/v1/events', undefined, ['events:read', 'inbound_endpoints:read'])
    expect(events.body.data.map((x: any) => x.type).filter((t: string) => t.startsWith('inbound_webhook.'))).toEqual([])
  })

  it('delete_body needs :write: read answers 403 and changes nothing, write answers 200', async () => {
    const ep = await k.endpoint('github')
    const r = await k.receive(ep.id)
    expect(refusal(await k.owner('POST', `${PATH}/${r.id}/delete-body`, undefined, READ))).toEqual([
      403,
      'insufficient_scope',
    ])
    expect((await k.e.rows('inbound_webhooks'))[0]!.body_deleted_at).toBeNull()
    expect((await k.owner('POST', `${PATH}/${r.id}/delete-body`, undefined, WRITE)).status).toBe(200)
  })
})

describe('4. the deploy agent (D6)', () => {
  let d: DeployKit
  beforeAll(async () => {
    d = await openDeployKit()
  })
  afterAll(() => d.close())
  beforeEach(() => d.reset())

  it('is refused every receipt read and the body deletion, with its real key through the real authenticator', async () => {
    const deploy = await d.seedDeploy(['contacts:read'])
    const unknown = '0190b2c4-0000-7000-8000-00000000dead'
    expect(refusal(await d.withKey(deploy.key, 'GET', PATH))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await d.withKey(deploy.key, 'GET', `${PATH}/${unknown}`))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await d.withKey(deploy.key, 'GET', `${PATH}/${unknown}/content`))).toEqual([
      403,
      'insufficient_scope',
    ])
    expect(refusal(await d.withKey(deploy.key, 'POST', `${PATH}/${unknown}/delete-body`))).toEqual([
      403,
      'insufficient_scope',
    ])
  })
})

describe('4. the events reach subscriptions filtered on endpoint and verified (API1032)', () => {
  let w: WebhookKit
  const objects = memoryObjectStore()
  beforeAll(async () => {
    w = await openWebhookKit()
  })
  afterAll(() => w.close())
  beforeEach(() => w.reset())

  it('a subscription on endpoint github and verified true gets the matching receipt and skips one on another endpoint and an unverified one', async () => {
    const agent = await w.seedAgent(['events:read', 'inbound_webhooks:read_metadata'])
    const sub = await w.create(agent, {
      event_types: ['inbound_webhook.received'],
      where: { endpoint: 'github', verified: 'true' },
    })
    const mk = async (name: string) => {
      const r = await w.call(
        { as: 'user', scopes: ['inbound_endpoints:write'] },
        'POST',
        '/meta/v1/inbound-endpoints',
        { name, scheme: 'none' },
      )
      expect(r.status, r.text).toBe(201)
      return r.body.id as string
    }
    const github = await mk('github')
    const stripe = await mk('stripe')
    await receiveOn(w.e, objects, github, { verified: true })
    await receiveOn(w.e, objects, github, { verified: false })
    await receiveOn(w.e, objects, stripe, { verified: true })
    await w.dispatch()
    const delivered = await w.deliveries(sub.id)
    expect(delivered).toHaveLength(1)
    const event = (await w.e.events()).find(
      (x: any) => x.type === 'inbound_webhook.received' && x.id === delivered[0]!.event_id,
    )
    expect(event!.after).toMatchObject({ endpoint: 'github', verified: true })
  })

  it('the condition names list filters only: a field the list does not filter on is refused at definition', async () => {
    const agent = await w.seedAgent(['events:read', 'inbound_webhooks:read_metadata'])
    const r = await w.owner('POST', '/meta/v1/webhooks', {
      agent_id: agent,
      url: URL_OK,
      event_types: ['inbound_webhook.received'],
      where: { storage_key: 'x' },
    })
    expect(r.status).toBe(400)
    expect(r.text).toContain('storage_key')
  })
})
