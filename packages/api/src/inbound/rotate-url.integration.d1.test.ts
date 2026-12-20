import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { HMAC, ONE, openInboundKit, type InboundKit } from '../test/inbound-kit.js'

// [[API1095]] group 6 (D35, 1095.9): `inbound_endpoints.rotate_url`: a new public id, the old one kept for 24 hours, a second rotation replacing it, `inbound_endpoint.updated` with both images.
const T0 = Date.parse('2026-12-20T10:00:00.000Z')
const HOUR = 3_600_000
let now = T0
let k: InboundKit
beforeAll(async () => {
  k = await openInboundKit({ clock: () => new Date(now) })
})
afterAll(() => k.close())
beforeEach(async () => {
  now = T0
  await k.reset()
})
const sel = (s: { id?: string; name?: string }) => `?${new URLSearchParams(s as Record<string, string>).toString()}`
const rotate = (s: { id?: string; name?: string }, scopes?: string[]) =>
  k.owner('POST', `${ONE}/rotate-url${sel(s)}`, undefined, scopes)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const PUBLIC_ID = /^inb_[0-9a-hjkmnp-tv-z]{26}$/
const updated = async (id: string) =>
  (
    await k.crm(
      'select type, "before", "after" from events where resource_id = ? and type = \'inbound_endpoint.updated\' order by seq',
      id,
    )
  ).map((e) => ({ before: JSON.parse(e.before), after: JSON.parse(e.after) }))

describe('6. rotate_url (D35)', () => {
  it('gives a new inb_ id and keeps the old one as previous until now + 24h, by id and by name, for every scheme', async () => {
    for (const body of [
      { name: 'a', ...HMAC },
      { name: 'b', scheme: 'standard_webhooks' },
      { name: 'c', scheme: 'none' },
    ]) {
      const ep = await k.create(body)
      const r = await rotate(body.name === 'b' ? { name: 'b' } : { id: ep.id })
      expect(r.status, body.name).toBe(200)
      expect(r.body.public_id).toMatch(PUBLIC_ID)
      expect(r.body.public_id).not.toBe(ep.public_id)
      expect(r.body.previous_public_id).toBe(ep.public_id)
      expect(r.body.previous_public_id_until).toBe(new Date(now + 24 * HOUR).toISOString())
      expect(r.body).toMatchObject({ id: ep.id, name: ep.name, scheme: ep.scheme })
      expect((await k.owner('GET', `${ONE}${sel({ id: ep.id })}`)).body.public_id).toBe(r.body.public_id)
    }
  })

  it('answers secret_set_at as every read does, and leaves the secret alone', async () => {
    const ep = await k.create({ name: 'a', ...HMAC })
    const before = await k.storedAll(ep.id)
    const r = await rotate({ id: ep.id })
    expect(r.body.secret_set_at).toBe(ep.secret_set_at)
    expect(await k.storedAll(ep.id)).toEqual(before)
  })

  it('a second rotation replaces the previous: at most one old URL lives', async () => {
    const ep = await k.create({ name: 'a', ...HMAC })
    now += HOUR
    const one = (await rotate({ id: ep.id })).body
    now += HOUR
    const two = (await rotate({ id: ep.id })).body
    expect(two.previous_public_id).toBe(one.public_id)
    expect(two.previous_public_id_until).toBe(new Date(now + 24 * HOUR).toISOString())
    expect([two.public_id, two.previous_public_id]).not.toContain(ep.public_id)
    expect(new Set([ep.public_id, one.public_id, two.public_id]).size).toBe(3)
    const stored = (await k.crm('select public_id, previous_public_id from inbound_endpoints where id = ?', ep.id))[0]!
    expect(stored).toEqual({ public_id: two.public_id, previous_public_id: one.public_id })
  })

  it('emits inbound_endpoint.updated with before and after images, and nothing else', async () => {
    const ep = await k.create({ name: 'a', ...HMAC })
    const events = (await k.crm('select count(*) as n from events'))[0]!.n
    const r = (await rotate({ name: 'a' })).body
    expect((await k.crm('select count(*) as n from events'))[0]!.n).toBe(events + 1)
    const [e] = await updated(ep.id)
    expect(e!.before).toMatchObject({
      id: ep.id,
      public_id: ep.public_id,
      previous_public_id: null,
      previous_public_id_until: null,
    })
    expect(e!.after).toMatchObject({
      id: ep.id,
      public_id: r.public_id,
      previous_public_id: ep.public_id,
      previous_public_id_until: r.previous_public_id_until,
    })
    expect(JSON.stringify(e)).not.toContain('secret_set_at')
  })

  it('a deleted or unknown endpoint is 404; both or neither selector is 400; read alone is 403; an agent holding write may rotate', async () => {
    const ep = await k.create({ name: 'a', ...HMAC })
    expect(refusal(await rotate({ id: '0190b2c4-0000-7000-8000-00000000dead' }))).toEqual([404, 'not_found'])
    expect(refusal(await rotate({ name: 'nobody' }))).toEqual([404, 'not_found'])
    expect(refusal(await rotate({}))).toEqual([400, 'validation_error'])
    expect(refusal(await rotate({ id: ep.id, name: 'a' }))).toEqual([400, 'validation_error'])
    expect(refusal(await rotate({ id: ep.id }, ['inbound_endpoints:read']))).toEqual([403, 'insufficient_scope'])
    const asAgent = await k.call(
      { as: 'agent', scopes: ['inbound_endpoints:write', 'agents:read'] },
      'POST',
      `${ONE}/rotate-url${sel({ id: ep.id })}`,
    )
    expect(asAgent.status).toBe(200)
    expect((await k.owner('DELETE', `${ONE}${sel({ id: ep.id })}`)).status).toBe(204)
    expect(refusal(await rotate({ id: ep.id }))).toEqual([404, 'not_found'])
    expect(refusal(await rotate({ name: 'a' }))).toEqual([404, 'not_found'])
  })

  it('is not proposable: the registry marks it ineligible, and an action request for it is refused', async () => {
    const { createVibaseRegistry } = await import('../operations.js')
    const op = createVibaseRegistry().get('inbound_endpoints.rotate_url') as {
      proposal?: { eligible: boolean }
      scope?: unknown
    }
    expect(op.proposal?.eligible).toBe(false)
    expect(op.scope).toEqual({ resource: 'inbound_endpoints', action: 'write' })
    const ep = await k.create({ name: 'a', ...HMAC })
    const r = await k.owner(
      'POST',
      '/meta/v1/action-requests',
      { operation: 'inbound_endpoints.rotate_url', arguments: { id: ep.id } },
      ['inbound_endpoints:write', 'action_requests:write', 'action_requests:read'],
    )
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect((await k.crm('select public_id from inbound_endpoints where id = ?', ep.id))[0]!.public_id).toBe(
      ep.public_id,
    )
  })

  it('drift: a change that lands between plan and write applies nothing: 409 conflict, the URL unchanged, no event', async () => {
    const ep = await k.create({ name: 'a', ...HMAC })
    const mark = (await k.crm('select count(*) as n from events'))[0]!.n
    k.e.betweenPlanAndCommit(async () => {
      await k.e
        .d1!.prepare("update inbound_endpoints set updated_at = '2026-12-21T00:00:00.000Z' where id = ?")
        .bind(ep.id)
        .run()
    })
    const r = await rotate({ id: ep.id })
    expect(refusal(r)).toEqual([409, 'conflict'])
    const row = (await k.crm('select public_id, previous_public_id from inbound_endpoints where id = ?', ep.id))[0]!
    expect(row).toEqual({ public_id: ep.public_id, previous_public_id: null })
    expect((await k.crm('select count(*) as n from events'))[0]!.n).toBe(mark)
  })
})
