import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { inboundSecretStore, openControlDb } from '@vibase/storage-d1'
import { clearD1, openLocalD1, type LocalD1 } from '@vibase/storage-d1/test'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { KEY_BYTES } from '../test/webhook-kit.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { SEED_AT } from '../test/insert.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[API1090]] D3: the inbound endpoint resource through REST on Miniflare D1: addressing by id or name (1090.8), the name conflict (1090.6), the per-scheme rules (1090.10).
let e: Engine
let local: LocalD1
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
  local = await openLocalD1(['control'], { control: ['control'] })
})
afterAll(async () => {
  await e.close()
  await local.dispose()
})
beforeEach(async () => {
  await e.reset()
  await clearD1(local.bindings.control!)
  // [[API1095]]: a signed endpoint needs the secret store and a credentials key, so the registry holds them (the secrets' own suites are `secrets.integration.d1.test.ts`).
  const registry = createVibaseRegistry({
    webhooks: {
      key: { bytes: KEY_BYTES, version: 1 },
      allowInsecureUrls: false,
      inboundSecrets: inboundSecretStore(openControlDb(local.bindings.control!)),
    },
  })
  app = createApp({ registry, storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
})

const BOTH = ['inbound_endpoints:read', 'inbound_endpoints:write', 'agents:read', 'events:read']
type Opts = { who?: 'owner' | 'agent'; scopes?: string[] }
const call = async (method: string, path: string, body?: unknown, opts: Opts = {}) => {
  const who = opts.who ?? 'owner'
  const token = mintTestUserToken({
    userId: who === 'agent' ? e.agentId : e.userId,
    organizationId: e.organizationId,
    scopes: opts.scopes ?? BOTH,
    kind: who === 'agent' ? 'agent' : 'user',
  })
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const PATH = '/meta/v1/inbound-endpoints'
const ONE = `${PATH}/one`
type Sel = { id?: string; name?: string }
const qs = (sel: Sel) => new URLSearchParams(sel as Record<string, string>).toString()
const create = (body: unknown, opts: Opts = {}) => call('POST', PATH, body, opts)
const get = (sel: Sel, opts: Opts = {}) => call('GET', `${ONE}?${qs(sel)}`, undefined, opts)
const patch = (sel: Sel, body: unknown, opts: Opts = {}) => call('PATCH', `${ONE}?${qs(sel)}`, body, opts)
const del = (sel: Sel, opts: Opts = {}) => call('DELETE', `${ONE}?${qs(sel)}`, undefined, opts)
const list = (query = '', opts: Opts = {}) => call('GET', `${PATH}${query ? `?${query}` : ''}`, undefined, opts)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const events = async (prefix = 'inbound_endpoint.') =>
  (await e.events()).filter((x: any) => String(x.type).startsWith(prefix))
const UNKNOWN = '0190b2c4-0000-7000-8000-00000000dead'
const PUBLIC_ID = /^inb_[0-9a-hjkmnp-tv-z]{26}$/
const HMAC = {
  scheme: 'hmac',
  signature_header: 'X-Hub-Signature-256',
  signature_encoding: 'hex',
  signature_prefix: 'sha256=',
}
const counts = async () => ({
  principals: (await e.rows('principals')).length,
  agents: (await e.rows('agents')).length,
  endpoints: (await e.rows('inbound_endpoints')).length,
  events: (await e.events()).length,
})

describe('the resource: create, list, get, update, delete (D3)', () => {
  it('creates an endpoint: the record, a minted inb_ public id, no url and no secret, 201', async () => {
    const r = await create({ name: 'github', ...HMAC, event_id_header: 'X-GitHub-Delivery' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({
      name: 'github',
      scheme: 'hmac',
      signature_header: 'X-Hub-Signature-256',
      signature_encoding: 'hex',
      signature_prefix: 'sha256=',
      event_id_header: 'X-GitHub-Delivery',
      event_id_field: null,
      integration: null,
      previous_public_id: null,
      previous_public_id_until: null,
      created_by: e.userId,
      agent_id: r.body.id,
    })
    expect(r.body.public_id).toMatch(PUBLIC_ID)
    // [[API1091]]: the derived url is on every answer, null while the instance has no public base URL (endpoint-url.integration.d1.test.ts)
    expect(r.body.url).toBeNull()
    expect(r.body).not.toHaveProperty('deleted_at')
    // the secret itself is never on the record; only when it was written (1095.6)
    expect(Object.keys(r.body).filter((k) => /secret/.test(k))).toEqual(['secret_set_at'])
    expect(r.body.secret_set_at).not.toBeNull()
  })

  it('lists with paging and a name filter, gets by id and by name, updates, deletes (soft); a deleted endpoint is gone from list and get', async () => {
    const a = await create({ name: 'alpha', scheme: 'none' })
    const b = await create({ name: 'bravo', scheme: 'none' })
    const c = await create({ name: 'charlie', scheme: 'none' })
    const page1 = await list('limit=2')
    expect(page1.status).toBe(200)
    expect(page1.body.data).toHaveLength(2)
    expect(page1.body.next_cursor).not.toBeNull()
    const page2 = await list(`limit=2&after=${page1.body.next_cursor}`)
    expect(page2.body.data).toHaveLength(1)
    const seen = [...page1.body.data, ...page2.body.data].map((x: any) => x.id).sort()
    expect(seen).toEqual([a.body.id, b.body.id, c.body.id].sort())
    expect((await list('name=bravo')).body.data.map((x: any) => x.id)).toEqual([b.body.id])
    expect((await get({ id: a.body.id })).body).toEqual(a.body)
    expect((await get({ name: 'alpha' })).body).toEqual(a.body)
    const upd = await patch({ name: 'alpha' }, { scheme: 'hmac_timestamped', signature_header: 'Stripe-Signature' })
    expect(upd.status).toBe(200)
    expect(upd.body).toMatchObject({
      scheme: 'hmac_timestamped',
      signature_header: 'Stripe-Signature',
      public_id: a.body.public_id,
    })
    expect(new Date(upd.body.updated_at).getTime()).toBeGreaterThanOrEqual(new Date(a.body.updated_at).getTime())
    expect((await del({ id: a.body.id })).status).toBe(204)
    expect(refusal(await get({ id: a.body.id }))).toEqual([404, 'not_found'])
    expect((await list()).body.data.map((x: any) => x.id)).not.toContain(a.body.id)
    expect((await e.rows('inbound_endpoints')).find((x: any) => x.id === a.body.id)!.deleted_at).not.toBeNull()
  })

  it('emits inbound_endpoint.created, .updated and .deleted, each with its image, and never a hidden webhook.* type', async () => {
    const r = await create({ name: 'github', ...HMAC })
    await patch({ id: r.body.id }, { signature_prefix: null })
    await del({ id: r.body.id })
    const ev = (await events()).filter((x: any) => x.resource_id === r.body.id)
    expect(ev.map((x: any) => x.type)).toEqual([
      'inbound_endpoint.created',
      'inbound_endpoint.updated',
      'inbound_endpoint.deleted',
    ])
    expect(ev[0]!.before).toBeNull()
    expect(ev[0]!.after).toMatchObject({
      name: 'github',
      public_id: r.body.public_id,
      scheme: 'hmac',
      signature_prefix: 'sha256=',
    })
    expect(ev[1]!.before).toMatchObject({ signature_prefix: 'sha256=' })
    expect(ev[1]!.after).toMatchObject({ signature_prefix: null })
    expect(ev[2]!.before).toMatchObject({ name: 'github' })
    expect(ev[2]!.after).toBeNull()
    expect((await e.events()).filter((x: any) => String(x.type).startsWith('webhook.'))).toEqual([])
  })

  it('403 without each scope: read cannot write, write is not read', async () => {
    const r = await create({ name: 'github', scheme: 'none' })
    const readOnly = { scopes: ['inbound_endpoints:read'] }
    const writeOnly = { scopes: ['inbound_endpoints:write'] }
    expect(refusal(await create({ name: 'x', scheme: 'none' }, readOnly))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await patch({ id: r.body.id }, { scheme: 'none' }, readOnly))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await del({ id: r.body.id }, readOnly))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await list('', { scopes: [] }))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await get({ id: r.body.id }, { scopes: [] }))).toEqual([403, 'insufficient_scope'])
    expect((await get({ id: r.body.id }, readOnly)).status).toBe(200)
    expect((await list('', readOnly)).status).toBe(200)
    expect(refusal(await get({ id: r.body.id }, writeOnly))).toEqual([403, 'insufficient_scope'])
  })

  it('an agent holding the scopes may write (the scopes are agent-grantable) and is attributed', async () => {
    const r = await create({ name: 'agentmade', scheme: 'none' }, { who: 'agent' })
    expect(r.status).toBe(201)
    expect(r.body.created_by).toBe(e.agentId)
    expect((await patch({ name: 'agentmade' }, { event_id_field: 'id' }, { who: 'agent' })).status).toBe(200)
    expect((await del({ name: 'agentmade' }, { who: 'agent' })).status).toBe(204)
  })
})

describe('addressing by id or by name (1090.8)', () => {
  it('get, update and delete are each reached by id and by name', async () => {
    const r = await create({ name: 'tally-demo', scheme: 'none' })
    for (const sel of [{ id: r.body.id }, { name: 'tally-demo' }]) {
      expect((await get(sel)).body.id).toBe(r.body.id)
      expect((await patch(sel, { event_id_field: 'eventId' })).status).toBe(200)
    }
    expect((await get({ name: 'tally-demo' })).body.event_id_field).toBe('eventId')
    expect((await del({ name: 'tally-demo' })).status).toBe(204)
    const again = await create({ name: 'by-id', scheme: 'none' })
    expect((await del({ id: again.body.id })).status).toBe(204)
  })

  it('both or neither is 400 on each of the three, and nothing is written', async () => {
    const r = await create({ name: 'tally-demo', scheme: 'none' })
    const mark = await counts()
    const both = { id: r.body.id, name: 'tally-demo' }
    expect(refusal(await get(both))).toEqual([400, 'validation_error'])
    expect(refusal(await get({}))).toEqual([400, 'validation_error'])
    expect(refusal(await patch(both, { event_id_field: 'x' }))).toEqual([400, 'validation_error'])
    expect(refusal(await patch({}, { event_id_field: 'x' }))).toEqual([400, 'validation_error'])
    expect(refusal(await del(both))).toEqual([400, 'validation_error'])
    expect(refusal(await del({}))).toEqual([400, 'validation_error'])
    expect(await counts()).toEqual(mark)
  })

  it('an unknown or deleted name or id is 404; a name that looks like a UUID is read as a name only', async () => {
    const r = await create({ name: 'gone', scheme: 'none' })
    await del({ name: 'gone' })
    expect(refusal(await get({ name: 'gone' }))).toEqual([404, 'not_found'])
    expect(refusal(await get({ name: 'never-was' }))).toEqual([404, 'not_found'])
    expect(refusal(await get({ id: UNKNOWN }))).toEqual([404, 'not_found'])
    expect(refusal(await patch({ name: 'gone' }, { event_id_field: 'x' }))).toEqual([404, 'not_found'])
    expect(refusal(await del({ name: 'gone' }))).toEqual([404, 'not_found'])
    // a name shaped like a UUID is read as a name under `name` and as an id under `id`, never both
    const lookalike = 'abcdef01-2345-6789-abcd-ef0123456789'
    const other = await create({ name: lookalike, scheme: 'none' })
    expect(other.status).toBe(201)
    expect((await get({ name: lookalike })).body.id).toBe(other.body.id)
    expect(refusal(await get({ id: lookalike }))).toEqual([404, 'not_found'])
    expect(refusal(await get({ name: other.body.id }))).toEqual([400, 'validation_error'])
    expect(refusal(await get({ id: r.body.id }))).toEqual([404, 'not_found'])
  })

  it('a name that breaks the name pattern is 400 on create and as a selector', async () => {
    for (const name of ['', 'Upper', '1starts-with-digit', 'under_score', 'x'.repeat(41)])
      expect(refusal(await create({ name, scheme: 'none' }))).toEqual([400, 'validation_error'])
    expect(refusal(await get({ name: 'Bad Name' }))).toEqual([400, 'validation_error'])
  })

  it('update refuses name and public_id (and id) in the body, writing nothing', async () => {
    const r = await create({ name: 'fixed', scheme: 'none' })
    const mark = await counts()
    for (const body of [
      { name: 'other' },
      { public_id: 'inb_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      { id: UNKNOWN },
      { agent_id: UNKNOWN },
    ])
      expect(refusal(await patch({ id: r.body.id }, body))).toEqual([400, 'validation_error'])
    expect(refusal(await patch({ id: r.body.id }, {}))).toEqual([400, 'validation_error'])
    expect(await counts()).toEqual(mark)
  })
})

describe('the public id and the name conflict (1090.6)', () => {
  it('public ids differ across creates; a deleted endpoint name may be reused and gets a new public id', async () => {
    const first = await create({ name: 'reuse', scheme: 'none' })
    const second = await create({ name: 'other', scheme: 'none' })
    expect(first.body.public_id).not.toBe(second.body.public_id)
    await del({ name: 'reuse' })
    const again = await create({ name: 'reuse', scheme: 'none' })
    expect(again.status).toBe(201)
    expect(again.body.id).not.toBe(first.body.id)
    expect(again.body.public_id).toMatch(PUBLIC_ID)
    expect(again.body.public_id).not.toBe(first.body.public_id)
  })

  it('a live name taken is 409 inbound_endpoint_name_exists naming the holder, writing nothing', async () => {
    const first = await create({ name: 'taken', scheme: 'none' })
    const mark = await counts()
    const dup = await create({ name: 'taken', ...HMAC })
    expect(refusal(dup)).toEqual([409, 'inbound_endpoint_name_exists'])
    expect(dup.body.error.message).toContain(first.body.id)
    expect(await counts()).toEqual(mark)
  })

  it('a create that loses the name between plan and commit answers 409 inbound_endpoint_name_exists, never 500, and leaves no half-written principal', async () => {
    const mark = await counts()
    let rival = ''
    e.betweenPlanAndCommit(async () => {
      rival = '0190b2c4-0000-7000-8000-00000000c0de'
      await e.insert('principals', { id: rival, kind: 'agent', created_at: SEED_AT })
      await e.insert('agents', { id: rival, name: 'race', scopes: [], disabled_at: null })
      await e.insert('inbound_endpoints', {
        id: rival,
        agent_id: rival,
        name: 'race',
        public_id: 'inb_0000000000000000000000000a'.replace(/0/g, 'a'),
        scheme: 'none',
      })
    })
    const r = await create({ name: 'race', scheme: 'none' })
    expect(refusal(r)).toEqual([409, 'inbound_endpoint_name_exists'])
    const after = await counts()
    expect(after.endpoints).toBe(mark.endpoints + 1) // the rival's only
    expect(after.principals).toBe(mark.principals + 1)
    expect(after.agents).toBe(mark.agents + 1)
    expect((await events()).filter((x: any) => x.resource_id !== rival)).toEqual([])
  })

  it('two concurrent creates of one name end with one row and one 409, never 500', async () => {
    const [x, y] = await Promise.all([
      create({ name: 'twins', scheme: 'none' }),
      create({ name: 'twins', scheme: 'none' }),
    ])
    expect([x.status, y.status].sort()).toEqual([201, 409])
    const loser = x.status === 409 ? x : y
    expect(refusal(loser)).toEqual([409, 'inbound_endpoint_name_exists'])
    expect((await e.rows('inbound_endpoints')).filter((r: any) => r.name === 'twins')).toHaveLength(1)
  })
})

describe('scheme validation (1090.10, matrix)', () => {
  type Case = [label: string, body: Record<string, unknown>, field: string | null]
  const cases: Case[] = [
    ['hmac valid', HMAC, null],
    ['hmac valid without a prefix', { scheme: 'hmac', signature_header: 'X-Sig', signature_encoding: 'base64' }, null],
    ['hmac missing signature_header', { scheme: 'hmac', signature_encoding: 'hex' }, 'signature_header'],
    ['hmac missing signature_encoding', { scheme: 'hmac', signature_header: 'X-Sig' }, 'signature_encoding'],
    [
      'hmac bad encoding',
      { scheme: 'hmac', signature_header: 'X-Sig', signature_encoding: 'base32' },
      'signature_encoding',
    ],
    ['hmac_timestamped valid', { scheme: 'hmac_timestamped', signature_header: 'Stripe-Signature' }, null],
    ['hmac_timestamped missing signature_header', { scheme: 'hmac_timestamped' }, 'signature_header'],
    [
      'hmac_timestamped forbids signature_encoding',
      { scheme: 'hmac_timestamped', signature_header: 'S', signature_encoding: 'hex' },
      'signature_encoding',
    ],
    [
      'hmac_timestamped forbids signature_prefix',
      { scheme: 'hmac_timestamped', signature_header: 'S', signature_prefix: 'v1=' },
      'signature_prefix',
    ],
    ['standard_webhooks valid', { scheme: 'standard_webhooks' }, null],
    [
      'standard_webhooks forbids signature_header',
      { scheme: 'standard_webhooks', signature_header: 'S' },
      'signature_header',
    ],
    [
      'standard_webhooks forbids signature_encoding',
      { scheme: 'standard_webhooks', signature_encoding: 'hex' },
      'signature_encoding',
    ],
    [
      'standard_webhooks forbids signature_prefix',
      { scheme: 'standard_webhooks', signature_prefix: 'x' },
      'signature_prefix',
    ],
    ['none valid', { scheme: 'none' }, null],
    ['none forbids signature_header', { scheme: 'none', signature_header: 'S' }, 'signature_header'],
    ['none forbids signature_encoding', { scheme: 'none', signature_encoding: 'hex' }, 'signature_encoding'],
    ['none forbids signature_prefix', { scheme: 'none', signature_prefix: 'x' }, 'signature_prefix'],
    ['scheme integration is refused in this cycle', { scheme: 'integration' }, 'scheme'],
    ['an unknown scheme', { scheme: 'rsa' }, 'scheme'],
    ['a missing scheme', {}, 'scheme'],
    ['an integration input is refused in this cycle', { scheme: 'none', integration: 'tally' }, 'integration'],
    [
      'event_id_header and event_id_field together',
      { scheme: 'none', event_id_header: 'X-Id', event_id_field: 'id' },
      'event_id_field',
    ],
    ['event_id_field of three segments', { scheme: 'none', event_id_field: 'data.event.id' }, null],
    ['event_id_field of four segments', { scheme: 'none', event_id_field: 'a.b.c.d' }, 'event_id_field'],
    ['event_id_field with an empty segment', { scheme: 'none', event_id_field: 'a..b' }, 'event_id_field'],
    ['event_id_header that is not a header name', { scheme: 'none', event_id_header: 'bad header' }, 'event_id_header'],
    [
      'signature_header that is not a header name',
      { scheme: 'hmac_timestamped', signature_header: 'bad header' },
      'signature_header',
    ],
  ]
  for (const [label, body, field] of cases)
    it(`create: ${label}`, async () => {
      const mark = await counts()
      const r = await create({ name: 'matrix', ...body })
      if (field === null) {
        expect(r.status).toBe(201)
        return
      }
      expect(refusal(r)).toEqual([400, 'validation_error'])
      expect(JSON.stringify(r.body)).toContain(field)
      expect(await counts()).toEqual(mark)
    })

  it('update re-validates the merged row: a leftover field the new scheme forbids, or a missing one, is refused and nothing is written', async () => {
    const r = await create({ name: 'merged', ...HMAC })
    const mark = await counts()
    const row = async () => (await e.rows('inbound_endpoints')).find((x: any) => x.id === r.body.id)
    const before = await row()
    const none = await patch({ id: r.body.id }, { scheme: 'none' })
    expect(refusal(none)).toEqual([400, 'validation_error'])
    expect(JSON.stringify(none.body)).toContain('signature_header')
    const ts = await patch({ id: r.body.id }, { scheme: 'hmac_timestamped' })
    expect(JSON.stringify(ts.body)).toContain('signature_encoding')
    expect(refusal(await patch({ id: r.body.id }, { signature_header: null }))).toEqual([400, 'validation_error'])
    expect(refusal(await patch({ id: r.body.id }, { event_id_header: 'X-Id', event_id_field: 'id' }))).toEqual([
      400,
      'validation_error',
    ])
    expect(refusal(await patch({ id: r.body.id }, { scheme: 'integration' }))).toEqual([400, 'validation_error'])
    expect(await counts()).toEqual(mark)
    expect(await row()).toEqual(before)
    const ok = await patch(
      { id: r.body.id },
      { scheme: 'none', signature_header: null, signature_encoding: null, signature_prefix: null },
    )
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({
      scheme: 'none',
      signature_header: null,
      signature_encoding: null,
      signature_prefix: null,
    })
    // a clear of one event-id source lets the other be set in the same patch
    expect((await patch({ id: r.body.id }, { event_id_header: 'X-Id' })).status).toBe(200)
    expect((await patch({ id: r.body.id }, { event_id_header: null, event_id_field: 'data.id' })).status).toBe(200)
  })
})
