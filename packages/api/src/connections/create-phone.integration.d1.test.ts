import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { uuidv7 } from '@vibase/storage'
import { createVibaseRegistry } from '../operations.js'
import { schemaDocument } from '../schema/document.js'
import { createApp } from '../rest/app.js'
import { DM_ID, DM_PROVIDER, dmConnector } from '../test/dm-connector.js'
import { d1Backend } from '../test/d1-backend.js'
import type { ContractSession, ContractTenant } from '../test/contract.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CHN213]] D5, D6, D3 (groups 6 and 7): `connections.create` over a phone-number connector. The kit's `address_kind` says which identity kind the address is; `schema.get` lists it.
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
})
afterEach(async () => {
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

const NOW = new Date('2026-12-01T10:00:00.000Z')
const mailProvider = defineProvider({ id: 'mailp' })
const mailConnector = () =>
  defineConnector({
    id: 'mailer',
    provider: mailProvider,
    channels: ['email'],
    capabilities: ['capture', 'send'],
    connect: (async (input: { address: string; capabilities: string[] }) => ({
      account_id: `acct-${input.address}`,
      capabilities: input.capabilities,
    })) as never,
  })
const dmTwo = () => dmConnector({ id: 'dm-two', provider: defineProvider({ id: 'dmfix2' }) })
const app = () =>
  createApp({
    storage: () => e.binding,
    userAuthenticator: fakeUserAuthenticator(),
    clock: () => NOW,
    newId: () => uuidv7(NOW),
    connectors: [dmConnector(), dmTwo(), mailConnector()],
  })
const create = async (body: Record<string, unknown>) => {
  const token = mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: ['connections:read', 'connections:write'],
    kind: 'user',
  })
  const res = await app().request('https://vibase.test/meta/v1/connections', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const dm = (address: string, over: Record<string, unknown> = {}) => create({ connector: DM_ID, address, ...over })
const TABLES = ['connections', 'identities', 'contacts', 'events'] as const
const snapshot = async () =>
  Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await e.rows(t)).length])))

describe('CHN213 group 6: connecting a phone number (D5)', () => {
  it('stores the number in E.164 with an own phone identity', async () => {
    const res = await dm('+1 (415) 555-0100')
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ connector: DM_ID, provider: DM_PROVIDER, capabilities: ['capture', 'send'] })
    const identities = await e.rows('identities')
    expect(identities).toHaveLength(1)
    expect(identities[0]).toMatchObject({ kind: 'phone', value: '+14155550100', own: true, contact_id: null })
    const [connection] = await e.rows('connections')
    expect(connection!.identity_id).toBe(identities[0]!.id)
  })

  it('refuses an invalid number 400 validation_error "address is not a valid phone number" and writes nothing', async () => {
    const before = await snapshot()
    for (const bad of ['not a number', '4155550100', '+0123', 'ann@example.test']) {
      const res = await dm(bad)
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('validation_error')
      expect(JSON.stringify(res.body)).toContain('address is not a valid phone number')
    }
    expect(await snapshot()).toEqual(before)
  })

  it('an email connector still refuses a bad email as today, and refuses a phone number as an email', async () => {
    const res = await create({ connector: 'mailer', address: 'nope' })
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('address is not a valid email address')
    const phone = await create({ connector: 'mailer', address: '+14155550100' })
    expect(phone.status).toBe(400)
    expect(JSON.stringify(phone.body)).toContain('address is not a valid email address')
    expect((await create({ connector: 'mailer', address: 'ann@example.test' })).status).toBe(201)
  })

  it('a second capturing connection on the same number is 409 capture_owned; a non-capturing one is allowed, in both orders', async () => {
    // capturing first: a second capturing one is refused, a send-only one is allowed
    expect(
      (await create({ connector: DM_ID, address: '+14155550100', capabilities: ['capture', 'send'] })).status,
    ).toBe(201)
    const refused = await create({ connector: DM_ID, address: '+1 415 555 0100', capabilities: ['capture'] })
    expect([refused.status, refused.body.error.code]).toEqual([409, 'capture_owned'])
    expect((await create({ connector: DM_ID, address: '+14155550100', capabilities: ['send'] })).status).toBe(201)

    // non-capturing first: a capturing one is then allowed
    expect((await create({ connector: DM_ID, address: '+14155550111', capabilities: ['send'] })).status).toBe(201)
    expect((await create({ connector: DM_ID, address: '+14155550111', capabilities: ['capture'] })).status).toBe(201)
  })

  it('#1162 (CHN211 D25): a phone number stays one account across providers: a capturing connection of another provider is 409 capture_owned', async () => {
    expect((await create({ connector: DM_ID, address: '+14155550100', capabilities: ['capture'] })).status).toBe(201)
    const refused = await create({ connector: 'dm-two', address: '+14155550100', capabilities: ['capture'] })
    expect([refused.status, refused.body.error.code]).toEqual([409, 'capture_owned'])
  })

  it('refuses an unknown connector before it looks at the address: 404 connector_not_installed, not a validation error', async () => {
    const res = await create({ connector: 'nobody', address: 'not a number' })
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('connector_not_installed')
  })
})

describe('CHN213 group 7: schema.get lists each connector’s address_kind (D5)', () => {
  let s: ContractSession
  let t: ContractTenant
  beforeAll(async () => {
    s = await d1Backend().open(createVibaseRegistry({ connectors: [dmConnector(), mailConnector()] }))
  })
  afterAll(async () => {
    await s.close()
  })
  beforeEach(async () => {
    t = (await s.reset()).a
  })

  it('answers phone for the fixture and email for a connector that declares none', async () => {
    const res = await s.call(t, 'agent', ['schema:read'], 'GET', '/meta/v1/schema')
    expect(res.status).toBe(200)
    const doc = schemaDocument.parse(await res.json())
    expect(doc.connectors.map((c) => [c.id, (c as { address_kind?: string }).address_kind])).toEqual([
      [DM_ID, 'phone'],
      ['mailer', 'email'],
    ])
  })
})
