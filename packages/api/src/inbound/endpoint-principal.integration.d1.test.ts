import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { SEED_AT } from '../test/insert.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[API1090]] D4: an endpoint's agent principal is managed by its endpoint, as a form's is ([[CHN420]] D4, [[CHN423]]). Fixtures that the API will not build are direct inserts.
let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  app = createApp({ storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
})

const ALL = ['inbound_endpoints:read', 'inbound_endpoints:write', 'agents:read', 'agents:write', 'events:read']
const call = async (method: string, path: string, body?: unknown, scopes: string[] = ALL) => {
  const token = mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes, kind: 'user' })
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const EP = '/meta/v1/inbound-endpoints'
const AGENTS = '/meta/v1/agents'
const createEp = (name: string) => call('POST', EP, { name, scheme: 'none' })
const delEp = (id: string) => call('DELETE', `${EP}/one?id=${id}`)
const agentOf = async (id: string) => (await call('GET', `${AGENTS}/${id}`)).body
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const typesSince = async (n: number) => (await e.events()).slice(n).map((x: any) => x.type)

let seeded = 0
/** An endpoint with its principal and agent rows, inserted directly; `agent` overrides the agent row (an earlier disabled_at), `deleted` soft-deletes the endpoint. */
const seedEndpoint = async (over: { deleted?: boolean; agent?: Record<string, unknown> } = {}) => {
  seeded++
  const id = `0190b2c4-0000-7000-8000-0000000b${String(seeded).padStart(4, '0')}`
  await e.insert('principals', { id, kind: 'agent', created_at: SEED_AT })
  await e.insert('agents', { id, name: `seed-${seeded}`, scopes: [], disabled_at: null, ...over.agent })
  await e.insert('inbound_endpoints', {
    id,
    agent_id: id,
    name: `seed-${seeded}`,
    public_id: `inb_${String(seeded).padStart(26, '0').replace(/0/g, 'a')}`,
    scheme: 'none',
    ...(over.deleted ? { deleted_at: SEED_AT } : {}),
  })
  return id
}
const snapshot = async () => ({
  agents: await e.rows('agents'),
  endpoints: await e.rows('inbound_endpoints'),
  events: (await e.events()).length,
})

describe('5. the principal is made and disabled with the endpoint', () => {
  it('create leaves one principals row, one keyless enabled agents row and one endpoint row sharing the id, then agent.created before inbound_endpoint.created, each by the caller', async () => {
    const before = { principals: (await e.rows('principals')).length, agents: (await e.rows('agents')).length }
    const mark = (await e.events()).length
    const r = await createEp('github')
    expect(r.status).toBe(201)
    const id = r.body.id as string
    expect((await e.rows('principals')).length).toBe(before.principals + 1)
    expect((await e.rows('agents')).length).toBe(before.agents + 1)
    expect((await e.rows('principals')).find((p) => p.id === id)?.kind).toBe('agent')
    const agent = (await e.rows('agents')).find((a) => a.id === id)!
    expect(agent).toMatchObject({ name: 'github', scopes: [], disabled_at: null, created_by: e.userId })
    expect(agent.auth_subject ?? null).toBeNull()
    const row = (await e.rows('inbound_endpoints')).find((x) => x.id === id)!
    expect(row).toMatchObject({ agent_id: id, created_by: e.userId, name: 'github' })
    expect(await typesSince(mark)).toEqual(['agent.created', 'inbound_endpoint.created'])
    const ev = (await e.events()).slice(mark)
    expect(ev.map((x: any) => x.resource_id)).toEqual([id, id])
    expect(ev.map((x: any) => x.actor_id)).toEqual([e.userId, e.userId])
    expect((await agentOf(id)).id).toBe(id)
  })

  it('delete disables the agent with agent.updated before inbound_endpoint.deleted; the agent stays listed', async () => {
    const r = await createEp('github')
    const mark = (await e.events()).length
    expect((await delEp(r.body.id)).status).toBe(204)
    expect(await typesSince(mark)).toEqual(['agent.updated', 'inbound_endpoint.deleted'])
    const agent = await agentOf(r.body.id)
    expect(agent.disabled_at).not.toBeNull()
    expect(((await call('GET', AGENTS)).body.data as any[]).map((a) => a.id)).toContain(r.body.id)
  })

  it('an agent already disabled is left alone: its disabled_at is kept and only inbound_endpoint.deleted is emitted', async () => {
    const earlier = '2026-10-22T09:00:00.000Z'
    const id = await seedEndpoint({ agent: { disabled_at: earlier } })
    const mark = (await e.events()).length
    expect((await delEp(id)).status).toBe(204)
    expect(await typesSince(mark)).toEqual(['inbound_endpoint.deleted'])
    expect((await agentOf(id)).disabled_at).toBe(earlier)
  })

  it('a concurrent change of the endpoint between plan and commit leaves the unit whole: one agent.updated and one inbound_endpoint.deleted', async () => {
    const r = await createEp('github')
    const mark = (await e.events()).length
    e.betweenPlanAndCommit(
      async () => void (await e.update('inbound_endpoints', r.body.id, { event_id_field: 'changed' })),
    )
    expect((await delEp(r.body.id)).status).toBe(204)
    expect(await typesSince(mark)).toEqual(['agent.updated', 'inbound_endpoint.deleted'])
    expect((await agentOf(r.body.id)).disabled_at).not.toBeNull()
  })

  it('a unit that cannot commit (the endpoint deleted by a concurrent writer) applies nothing: the agent stays enabled', async () => {
    const r = await createEp('github')
    const mark = (await e.events()).length
    e.betweenPlanAndCommit(async () => void (await e.update('inbound_endpoints', r.body.id, { deleted_at: SEED_AT })))
    expect(refusal(await delEp(r.body.id))).toEqual([409, 'conflict'])
    expect(await typesSince(mark)).toEqual([])
    expect((await agentOf(r.body.id)).disabled_at).toBeNull()
  })

  it('a second delete is 404 and writes nothing', async () => {
    const r = await createEp('github')
    await delEp(r.body.id)
    const before = await snapshot()
    expect(refusal(await delEp(r.body.id))).toEqual([404, 'not_found'])
    expect(await snapshot()).toEqual(before)
  })

  it('update leaves the agent alone (the name is immutable): one inbound_endpoint.updated, no agent.updated', async () => {
    const r = await createEp('github')
    const mark = (await e.events()).length
    expect((await call('PATCH', `${EP}/one?id=${r.body.id}`, { event_id_field: 'id' })).status).toBe(200)
    expect(await typesSince(mark)).toEqual(['inbound_endpoint.updated'])
    expect((await agentOf(r.body.id)).name).toBe('github')
  })
})

describe('6. agents.update refuses an endpoint principal (matrix: body shape x endpoint state)', () => {
  const shapes: [string, Record<string, unknown>][] = [
    ['name', { name: 'Renamed' }],
    ['disabled false', { disabled: false }],
    ['disabled true', { disabled: true }],
    ['scopes', { scopes: ['contacts:read'] }],
    ['add_scopes', { add_scopes: ['contacts:read'] }],
    ['remove_scopes', { remove_scopes: ['contacts:read'] }],
    ['empty body', {}],
  ]
  for (const state of ['live', 'deleted'] as const)
    for (const [label, body] of shapes)
      it(`${state} endpoint, ${label}: 409 endpoint_principal, agent row and event log unchanged`, async () => {
        const id = await seedEndpoint({
          deleted: state === 'deleted',
          agent: state === 'deleted' ? { disabled_at: SEED_AT } : {},
        })
        const before = await snapshot()
        const r = await call('PATCH', `${AGENTS}/${id}`, body)
        expect(refusal(r)).toEqual([409, 'endpoint_principal'])
        expect(r.body.error.message).toContain(`managed by inbound endpoint ${id}`)
        expect(await snapshot()).toEqual(before)
      })

  it('an ordinary agent, even one named like an endpoint, is still updated; a form agent still answers form_principal', async () => {
    const made = await createEp('github')
    const ordinary = await call('POST', AGENTS, { name: 'github' })
    expect(ordinary.status).toBe(201)
    expect((await call('PATCH', `${AGENTS}/${ordinary.body.id}`, { name: 'Other', disabled: true })).status).toBe(200)
    expect(refusal(await call('PATCH', `${AGENTS}/${made.body.id}`, { name: 'x' }))).toEqual([
      409,
      'endpoint_principal',
    ])
    const formId = '0190b2c4-0000-7000-8000-0000000a0001'
    await e.insert('principals', { id: formId, kind: 'agent', created_at: SEED_AT })
    await e.insert('agents', { id: formId, name: 'Site', scopes: [], disabled_at: null })
    await e.insert('forms', {
      id: formId,
      name: 'Site',
      public_id: 'frm_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      enabled: true,
      email_field: 'email',
      phone_field: null,
      name_field: 'name',
      consent_text: null,
    })
    expect(refusal(await call('PATCH', `${AGENTS}/${formId}`, { name: 'x' }))).toEqual([409, 'form_principal'])
  })

  it('the order: an invalid body is 400 and an unknown id is 404, both before the endpoint check', async () => {
    const id = await seedEndpoint()
    expect(refusal(await call('PATCH', `${AGENTS}/${id}`, { disabled: 'no' }))).toEqual([400, 'validation_error'])
    expect(refusal(await call('PATCH', `${AGENTS}/0190b2c4-0000-7000-8000-00000000dead`, { name: 'x' }))).toEqual([
      404,
      'not_found',
    ])
  })
})
