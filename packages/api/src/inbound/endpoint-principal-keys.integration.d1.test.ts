import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openApiKeyKit, type ApiKeyKit } from '../test/api-key-kit.js'
import { SEED_AT } from '../test/insert.js'

// [[API1090]] D4, 1090.5: api_keys.create refuses an endpoint's principal, live or deleted endpoint, decided from the CRM agent read before any control write.
let k: ApiKeyKit
beforeAll(async () => {
  k = await openApiKeyKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const KEYS = '/meta/v1/api-keys'
let seeded = 0
const seedEndpoint = async (deleted: boolean) => {
  seeded++
  const id = `0190b2c4-0000-7000-8000-0000000c${String(seeded).padStart(4, '0')}`
  await k.e.insert('principals', { id, kind: 'agent', created_at: SEED_AT })
  await k.e.insert('agents', { id, name: `endpoint-${seeded}`, scopes: [], disabled_at: deleted ? SEED_AT : null })
  await k.e.insert('inbound_endpoints', {
    id,
    agent_id: id,
    name: `endpoint-${seeded}`,
    public_id: `inb_${String(seeded).padStart(26, '0').replace(/0/g, 'a')}`,
    scheme: 'none',
    ...(deleted ? { deleted_at: SEED_AT } : {}),
  })
  return id
}

describe('api_keys.create and endpoint principals', () => {
  for (const deleted of [false, true])
    it(`${deleted ? 'a deleted' : 'a live'} endpoint's agent: 409 endpoint_principal, no api_keys row, no control_audit row`, async () => {
      const id = await seedEndpoint(deleted)
      const before = await k.counts()
      const r = await k.owner('POST', KEYS, { agent_id: id })
      expect([r.status, r.body.error.code]).toEqual([409, 'endpoint_principal'])
      expect(r.body.error.message).toBe(`managed by inbound endpoint ${id}; change the endpoint`)
      expect(await k.counts()).toEqual(before)
      expect(await k.ctl('select * from api_keys')).toEqual([])
    })

  it('an ordinary agent is still issued a key', async () => {
    expect((await k.owner('POST', KEYS, { agent_id: k.e.agentId })).status).toBe(201)
  })
})
