import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clerkUser, mintClerkToken } from '@vibase/api/test/clerk'
import { bootstrapD1, clerkKit, composeD1Worker, openWorkerD1, type ClerkKit, type WorkerD1 } from './test/kit.js'

// [[API1091]] group 7 (D3, 1091.4): the REAL composition supplies the endpoint's public base URL. The Worker is composed the way a deployment composes it (`composeD1Worker`, env as a deployment's variables), not with a hand-built runtime:
// an instance with `PUBLIC_BASE_URL` answers `url` on its endpoints, one without answers null.
const BASE = 'https://w.test'
let w: WorkerD1
let ck: ClerkKit
beforeAll(async () => {
  w = await openWorkerD1()
  ck = await clerkKit()
}, 30_000)
afterAll(() => w.dispose())
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
})

async function endpointAnswer(env: Record<string, string>) {
  await bootstrapD1(w.d1, { organizationName: 'Acme', agentName: 'bot', authOrgId: ck.issuer.issuer })
  ck.profiles.set('user_url_owner', clerkUser({ id: 'user_url_owner', email: 'owner@w.test', role: 'owner' }))
  const token = await mintClerkToken(ck.issuer, { sub: 'user_url_owner', extra: { vibase_role: 'owner' } })
  const wk = composeD1Worker({ ...ck.env, DB: w.d1, ...env }, { fetch: ck.fetch })
  const res = await wk.fetch(
    new Request(`${BASE}/meta/v1/inbound-endpoints`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'github', scheme: 'none' }),
    }),
  )
  return { status: res.status, body: (await res.json()) as any }
}

describe('the composed Worker answers the endpoint url (group 7)', () => {
  it('with PUBLIC_BASE_URL (a trailing slash trimmed) the url is that origin, /in/ and the public id', async () => {
    const r = await endpointAnswer({ PUBLIC_BASE_URL: 'https://crm.example.test/' })
    expect(r.status).toBe(201)
    expect(r.body.url).toBe(`https://crm.example.test/in/${r.body.public_id}`)
  })

  it('without PUBLIC_BASE_URL the url is null', async () => {
    const r = await endpointAnswer({})
    expect(r.status).toBe(201)
    expect(r.body).toHaveProperty('url', null)
  })
})
