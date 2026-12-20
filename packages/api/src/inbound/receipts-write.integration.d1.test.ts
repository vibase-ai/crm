import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openReceiptsKit, type ReceiptsKit } from '../test/receipts-kit.js'

// [[API1091]] D10, D12 (invariant 5 and 3): the receipt write program. No operation reaches it; the ingress ([[API1096]], `ingress.ts`) calls it, and the kit's `receive` is a seam that runs it the way the ingress does, for the receipt suites that need no request.
let k: ReceiptsKit
beforeAll(async () => {
  k = await openReceiptsKit()
})
afterAll(async () => {
  await k.close()
})
beforeEach(async () => {
  await k.reset()
})

const received = async () => (await k.e.events()).filter((x: any) => x.type === 'inbound_webhook.received')
const receipts = () => k.e.rows('inbound_webhooks')

describe('the write program (D10, D12)', () => {
  it('lands one row and one inbound_webhook.received in one unit, attributed to the endpoint agent, the image the row with no object key and no body', async () => {
    const ep = await k.endpoint('github')
    const before = (await k.e.events()).length
    const r = await k.receive(ep.id, {
      body: '{"hello":"world"}',
      eventId: 'evt_1',
      verified: true,
      contentType: 'application/json',
    })
    expect(r.outcome.duplicate).toBe(false)
    const rows = await receipts()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: r.id,
      endpoint_id: ep.id,
      endpoint: 'github',
      verified: true,
      provider_event_id: 'evt_1',
      content_type: 'application/json',
      size_bytes: 17,
      body_deleted_at: null,
      message_id: null,
      created_by: ep.id,
    })
    expect(rows[0]!.storage_key).toBe(r.keys.prefix)
    const evs = await received()
    expect(evs).toHaveLength(1)
    expect((await k.e.events()).length).toBe(before + 1)
    expect(evs[0]).toMatchObject({ resource_type: 'inbound_webhook', resource_id: r.id, actor_id: ep.id, before: null })
    const image = evs[0]!.after as Record<string, unknown>
    expect(Object.keys(image).sort()).toEqual(
      [
        'id',
        'endpoint_id',
        'endpoint',
        'verified',
        'provider_event_id',
        'content_type',
        'size_bytes',
        'received_at',
        'body_deleted_at',
        'message_id',
        'created_by',
        'created_at',
        'updated_at',
      ].sort(),
    )
    expect(JSON.stringify(image)).not.toContain('hello')
    expect(JSON.stringify(image)).not.toContain('orgs/')
    expect(r.outcome).toMatchObject({ duplicate: false, receipt: { id: r.id, endpoint: 'github' } })
  })

  it('a second write of the same (endpoint, event id) writes no row and no event and reports a duplicate', async () => {
    const ep = await k.endpoint('github')
    await k.receive(ep.id, { eventId: 'evt_1' })
    const events = (await k.e.events()).length
    const second = await k.receive(ep.id, { eventId: 'evt_1' })
    expect(second.outcome).toEqual({ duplicate: true })
    expect(await receipts()).toHaveLength(1)
    expect((await k.e.events()).length).toBe(events)
    expect(await received()).toHaveLength(1)
  })

  it('the same event id on another endpoint lands, and two writes with no event id both land', async () => {
    const a = await k.endpoint('alpha')
    const b = await k.endpoint('bravo')
    await k.receive(a.id, { eventId: 'evt_1' })
    expect((await k.receive(b.id, { eventId: 'evt_1' })).outcome.duplicate).toBe(false)
    expect((await k.receive(a.id)).outcome.duplicate).toBe(false)
    expect((await k.receive(a.id)).outcome.duplicate).toBe(false)
    expect(await receipts()).toHaveLength(4)
    expect(await received()).toHaveLength(4)
  })

  it('names the endpoint by its name at receipt time, from the database and not from the caller', async () => {
    const ep = await k.endpoint('github')
    const r = await k.receive(ep.id)
    expect((await receipts())[0]!.endpoint).toBe('github')
    expect((r.outcome as any).receipt.endpoint).toBe('github')
  })

  it('attributes the row and the event to the endpoint agent whoever runs the program, never to the caller', async () => {
    const ep = await k.endpoint('github')
    await k.receive(ep.id, { caller: 'user' })
    expect((await receipts())[0]!.created_by).toBe(ep.id)
    expect((await received())[0]!.actor_id).toBe(ep.id)
  })

  it('refuses a receipt for an unknown or deleted endpoint, writing nothing', async () => {
    const ep = await k.endpoint('github')
    const del = await k.owner('DELETE', `/meta/v1/inbound-endpoints/one?id=${ep.id}`)
    expect(del.status).toBe(204)
    // [[API1096]]: the ingress answers this refusal as `404 not_found`, so the code is pinned, not a loose throw.
    await expect(k.receive(ep.id)).rejects.toMatchObject({ status: 404, code: 'not_found' })
    await expect(k.receive('0190b2c4-0000-7000-8000-00000000dead')).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    })
    expect(await receipts()).toHaveLength(0)
  })
})
