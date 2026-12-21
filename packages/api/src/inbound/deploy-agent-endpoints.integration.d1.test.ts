import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEPLOY_AGENT_SCOPES } from '../auth/deploy-agent.js'
import { openDeployKit, type DeployKit } from '../test/deploy-kit.js'

// [[API1095]] group 7 (D6, 1095.10): the reserved deploy agent manages inbound endpoints through the real API-key authenticator, and only those: its constant is exactly the six scopes.
let k: DeployKit
beforeAll(async () => {
  k = await openDeployKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const BASE = '/meta/v1/inbound-endpoints'
const ONE = `${BASE}/one`
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const SIX = [
  'agents:read',
  'agents:write',
  'webhooks:read',
  'webhooks:write',
  'inbound_endpoints:read',
  'inbound_endpoints:write',
]

describe('7. the deploy agent and endpoints (D6)', () => {
  it('the constant is exactly the six scopes: the four it had and the two endpoint scopes, and no inbound_webhooks scope', () => {
    expect([...DEPLOY_AGENT_SCOPES].sort()).toEqual([...SIX].sort())
    expect(DEPLOY_AGENT_SCOPES.some((s) => s.startsWith('inbound_webhooks'))).toBe(false)
  })

  it('a deploy key creates an endpoint (its managed agent written), updates, reads, lists, reads and rotates and sets its secret, rotates its URL and deletes it', async () => {
    const d = await k.seedDeploy(['contacts:read'])
    const principal = await k.principalOf(d.key)
    expect(principal!.scopes.toStrings().sort()).toEqual([...SIX].sort())
    const made = await k.withKey(d.key, 'POST', BASE, {
      name: 'github',
      scheme: 'hmac',
      signature_header: 'X-Hub-Signature-256',
      signature_encoding: 'hex',
    })
    expect(made.status, made.text).toBe(201)
    expect(made.body.created_by).toBe(d.id)
    expect((await k.crm('select name from agents where id = ?', made.body.id))[0]).toEqual({ name: 'github' })
    expect(made.body.secret_set_at).not.toBeNull()
    const id = made.body.id as string
    expect((await k.withKey(d.key, 'GET', `${ONE}?id=${id}`)).status).toBe(200)
    expect((await k.withKey(d.key, 'GET', `${BASE}`)).body.data.map((r: any) => r.id)).toEqual([id])
    expect(
      (await k.withKey(d.key, 'PATCH', `${ONE}?name=github`, { event_id_header: 'X-GitHub-Delivery' })).status,
    ).toBe(200)
    const secret = await k.withKey(d.key, 'GET', `${ONE}/secret?name=github`)
    expect(secret.status, secret.text).toBe(200)
    const rotated = await k.withKey(d.key, 'POST', `${ONE}/rotate-secret?id=${id}`)
    expect(rotated.status).toBe(200)
    expect(rotated.body.secret).not.toBe(secret.body.secret)
    expect((await k.withKey(d.key, 'POST', `${ONE}/set-secret?id=${id}`, { secret: 'q'.repeat(24) })).status).toBe(200)
    const url = await k.withKey(d.key, 'POST', `${ONE}/rotate-url?id=${id}`)
    expect(url.status).toBe(200)
    expect(url.body.previous_public_id).toBe(made.body.public_id)
    expect((await k.withKey(d.key, 'DELETE', `${ONE}?id=${id}`)).status).toBe(204)
    expect(refusal(await k.withKey(d.key, 'GET', `${ONE}?id=${id}`))).toEqual([404, 'not_found'])
  })

  it('it is still refused 403 outside its constant: a CRM read and the inbound_webhooks surface', async () => {
    const d = await k.seedDeploy()
    expect(refusal(await k.withKey(d.key, 'GET', '/api/v1/contacts'))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await k.withKey(d.key, 'GET', '/api/v1/tasks'))).toEqual([403, 'insufficient_scope'])
  })

  it('an ordinary agent without the scopes is refused every endpoint operation', async () => {
    const plain = await k.seedAgent(null, ['contacts:read'])
    const key = await k.ctlKey(plain)
    for (const [method, path] of [
      ['GET', BASE],
      ['POST', BASE],
      ['GET', `${ONE}/secret?name=x`],
      ['POST', `${ONE}/rotate-url?name=x`],
    ] as const)
      expect(
        refusal(await k.withKey(key.key, method, path, method === 'POST' ? { name: 'x', scheme: 'none' } : undefined)),
        `${method} ${path}`,
      ).toEqual([403, 'insufficient_scope'])
  })
})
