// CHN1134 group 1 (matrix): the declaration (D12, D13) and `connect` (D14) against a fake Zernio. One case per row.
import { createFakeHost } from '@vibase/connector'
import { afterEach, describe, expect, it } from 'vitest'
import zernio from './index.js'
import { createFakeZernio, type FakeZernio } from './fake-zernio.js'
import { account, ACCOUNT_ID, API_KEY, WEBHOOK_SECRET } from './fixtures.js'

let fake: FakeZernio
afterEach(() => fake?.restore())

const hostWith = (settings: Record<string, string> = { api_key: API_KEY }) => createFakeHost({ settings })
const run = async (
  address: string,
  accounts: unknown[][] | undefined,
  settings?: Record<string, string>,
  extra = {},
) => {
  fake = createFakeZernio({ accounts, ...extra })
  fake.install()
  return zernio.connect!({ address, capabilities: ['capture', 'send'] }, hostWith(settings))
}

describe('CHN213 D12, D13 the declaration', () => {
  it('is connector zernio-dms of provider zernio: whatsapp, capture and send, a phone address, no contacts, claiming whatsapp events', () => {
    expect(zernio).toMatchObject({
      kind: 'vibase.connector',
      version: 1,
      id: 'zernio-dms',
      channels: ['whatsapp'],
      capabilities: ['capture', 'send'],
      address_kind: 'phone',
      contact_creation: 'none',
      receives: { where: { platform: ['whatsapp'] } },
    })
    expect(zernio.provider.id).toBe('zernio')
    expect(zernio.provider.settings).toEqual([
      { name: 'api_key', secret: true, required: true },
      { name: 'webhook_secret', secret: true, required: true, check: expect.any(Function) },
    ])
    for (const handler of ['connect', 'handle', 'send', 'reconcile'] as const)
      expect(zernio[handler]).toBeTypeOf('function')
    expect(zernio.provider.ingress).toBeTypeOf('function')
  })
  it('webhook_secret refuses a value that does not start with whsec_, naming the setting and never the value; accepts whsec_', () => {
    const check = zernio.provider.settings!.find((s) => s.name === 'webhook_secret')!.check!
    const refused = check('abc-not-a-secret')
    expect(refused).toMatch(/webhook_secret/)
    expect(refused).not.toContain('abc-not-a-secret')
    expect(check(WEBHOOK_SECRET)).toBeUndefined()
  })
})

describe('CHN213 D14 connect', () => {
  it('finds the account by its number, written any way, and answers its id and display name', async () => {
    for (const address of ['+14155550100', '14155550100', '+1 (415) 555-0100', '1-415-555-0100']) {
      const answer = await run(address, [[account()]])
      expect(answer, address).toEqual({
        account_id: ACCOUNT_ID,
        display_name: 'Acme Support',
        capabilities: ['capture', 'send'],
      })
    }
  })
  it('finds it on a later page of the list', async () => {
    const other = account({ id: 'other', username: '+1 415-555-0111' })
    const answer = await run('+14155550100', [[other], [account()]])
    expect(answer).toMatchObject({ account_id: ACCOUNT_ID })
    expect(fake.requests).toHaveLength(2)
  })
  it('no api_key setting is settings_missing, and Zernio is not called', async () => {
    const answer = await run('+14155550100', [[account()]], {})
    expect(answer).toMatchObject({ refused: { code: 'settings_missing' } })
    expect(fake.requests).toHaveLength(0)
  })
  it('no WhatsApp account with the number is account_not_found', async () => {
    expect(await run('+14155550199', [[account()]])).toMatchObject({ refused: { code: 'account_not_found' } })
  })
  it('the number on a non-WhatsApp account is account_not_found', async () => {
    const insta = account({ platform: 'instagram', username: '+1 415-555-0100' })
    expect(await run('+14155550100', [[insta]])).toMatchObject({ refused: { code: 'account_not_found' } })
  })
  it('the number on a disconnected or inactive account is account_not_found', async () => {
    expect(await run('+14155550100', [[account({ status: 'disconnected', isActive: false })]])).toMatchObject({
      refused: { code: 'account_not_found' },
    })
    expect(await run('+14155550100', [[account({ isActive: false })]])).toMatchObject({
      refused: { code: 'account_not_found' },
    })
  })
  it('needsReconnection is account_needs_reconnection', async () => {
    expect(await run('+14155550100', [[account({ needsReconnection: true })]])).toMatchObject({
      refused: { code: 'account_needs_reconnection' },
    })
  })
  it('a network error is zernio_unreachable', async () => {
    fake = createFakeZernio()
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    const answer = await zernio.connect!({ address: '+14155550100', capabilities: ['capture'] }, hostWith())
    expect(answer).toMatchObject({ refused: { code: 'zernio_unreachable' } })
    fake.restore()
  })
  it('a 5xx is zernio_unreachable', async () => {
    expect(await run('+14155550100', undefined, undefined, { accountsStatus: 503 })).toMatchObject({
      refused: { code: 'zernio_unreachable' },
    })
  })
  it('a 401 is zernio_key_rejected (the coder decision: D14 leaves it open)', async () => {
    expect(await run('+14155550100', undefined, undefined, { accountsStatus: 401 })).toMatchObject({
      refused: { code: 'zernio_key_rejected' },
    })
  })
  it('every call carries the bearer key, and no refusal holds it', async () => {
    const answers = [
      await run('+14155550199', [[account()]]),
      await run('+14155550100', undefined, undefined, { accountsStatus: 401 }),
      await run('+14155550100', undefined, undefined, { accountsStatus: 503 }),
    ]
    for (const a of answers) expect(JSON.stringify(a)).not.toContain(API_KEY)
    fake = createFakeZernio({ accounts: [[account()]] })
    fake.install()
    await zernio.connect!({ address: '+14155550100', capabilities: ['capture'] }, hostWith())
    expect(fake.requests.every((r) => r.authorization === `Bearer ${API_KEY}`)).toBe(true)
    expect(fake.requests[0]!.url).toContain('https://api.zernio.com/v2/accounts')
  })
})
