import { createHmac } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { nodeStreams } from '@vibase/api/test/streams'
import { MIGRATIONS } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { composeD1Worker, openWorkerPair, type WorkerPair } from './test/kit.js'
import { betterAuthOwner, type BetterAuthOwner } from './test/better-auth-owner.js'

// [[API1093]] group 8 (D33, 1093.7): the real composition's installed list reaches the resolver on `inbound_endpoints.create`, the callback at `/in/<public_id>` and the normalizer in `inbound_webhooks.capture`. The one thing only the real
// list carries is the test connector's integration name: composed with an empty list the same calls answer `400 integration_unknown` and `503 integration_unavailable`.
let w: WorkerPair
let owner: BetterAuthOwner
const bucket = fakeR2Bucket()
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())

const sign = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('base64')
const connector = defineConnector({
  id: 'acme-forms',
  provider: defineProvider({ id: 'acme-forms' }),
  inbound: {
    'acme-cb': {
      verify: async ({ body, headers, secrets }) => {
        const header = headers.get('x-acme-sig')
        const text = new TextDecoder().decode(body)
        return header !== null && secrets.some((s) => s !== undefined && header === sign(s, text))
      },
      event_id: { field: 'eventId' },
      normalize: (input) => {
        const j = input.json as { form: string; email: string; answers: Array<{ name: string; value: string }> }
        return { form: j.form, submitter: { email: j.email }, answers: j.answers }
      },
    },
  },
})
const KEY = Buffer.from(new Uint8Array(32).fill(5)).toString('base64')
const worker = (connectors: Parameters<typeof defineConnector>[0][] | unknown[]) =>
  composeD1Worker(
    { DB: w.d1, BODIES: bucket, CREDENTIALS_KEY: KEY, ...owner.env } as never,
    { connectors, streams: nodeStreams() } as never,
  )
const api = async (wk: ReturnType<typeof worker>, method: string, path: string, body?: unknown) => {
  const res = await wk.fetch(
    new Request(`https://w.test${path}`, {
      method,
      headers: { authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null, text }
}
const door = (wk: ReturnType<typeof worker>, publicId: string, body: string, signature: string) =>
  wk.fetch(
    new Request(`https://w.test/in/${publicId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acme-sig': signature },
      body,
    }),
  )
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  owner = await betterAuthOwner(w)
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
})

const DELIVERY = JSON.stringify({
  eventId: 'evt_9',
  form: 'Demo request',
  email: 'ada@example.com',
  answers: [{ name: 'Company', value: 'Acme' }],
})

describe('the installed list through the real composition', () => {
  it('resolves the integration on create, runs the callback at the door and the normalizer in capture', async () => {
    const wk = worker([connector])
    const created = await api(wk, 'POST', '/meta/v1/inbound-endpoints', { name: 'acme', integration: 'acme-cb' })
    expect(created.status, created.text).toBe(201)
    expect(created.body).toMatchObject({ scheme: 'integration', integration: 'acme-cb', event_id_field: 'eventId' })
    const secret = (await api(wk, 'GET', '/meta/v1/inbound-endpoints/one/secret?name=acme')).body.secret as string
    expect(secret).toMatch(/^[0-9a-f]{64}$/)

    const bad = await door(wk, created.body.public_id, DELIVERY, sign('nope', DELIVERY))
    expect(bad.status).toBe(401)
    const good = await door(wk, created.body.public_id, DELIVERY, sign(secret, DELIVERY))
    expect(good.status, await good.clone().text()).toBe(202)
    const receipt = (await good.json()) as { id: string }
    const [row] = ((await w.d1.prepare('select verified, provider_event_id from inbound_webhooks').all()).results ??
      []) as any[]
    expect(row).toMatchObject({ verified: 1, provider_event_id: 'evt_9' })

    const captured = await api(wk, 'POST', `/api/v1/inbound-webhooks/${receipt.id}/capture`, {})
    expect(captured.status, captured.text).toBe(200)
    expect(captured.body).toMatchObject({ existing: false })
    const forms = ((await w.d1.prepare('select name, intake from forms').all()).results ?? []) as any[]
    expect(forms).toEqual([{ name: 'Demo request', intake: 'none' }])
  })

  it('composed with an empty list the integration is unknown on create and unavailable at the door', async () => {
    const full = worker([connector])
    const created = await api(full, 'POST', '/meta/v1/inbound-endpoints', { name: 'acme', integration: 'acme-cb' })
    expect(created.status, created.text).toBe(201)
    const secret = (await api(full, 'GET', '/meta/v1/inbound-endpoints/one/secret?name=acme')).body.secret as string

    const empty = worker([])
    const refused = await api(empty, 'POST', '/meta/v1/inbound-endpoints', { name: 'other', integration: 'acme-cb' })
    expect([refused.status, refused.body.error.code]).toEqual([400, 'integration_unknown'])
    const unavailable = await door(empty, created.body.public_id, DELIVERY, sign(secret, DELIVERY))
    expect(unavailable.status).toBe(503)
    expect(((await w.d1.prepare('select id from inbound_webhooks').all()).results ?? []).length).toBe(0)
  })
})
