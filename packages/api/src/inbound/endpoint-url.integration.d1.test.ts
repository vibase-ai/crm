import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openReceiptsKit, type ReceiptsKit } from '../test/receipts-kit.js'

// [[API1091]] D3, 1090.2, 1091.4 (group 7): the endpoint's derived `url` on every answer, never stored and never in an event image; null without a public base URL.
const BASE = '/meta/v1/inbound-endpoints'
const ONE = `${BASE}/one`
const SCOPES = ['inbound_endpoints:read', 'inbound_endpoints:write', 'events:read']
const PUBLIC_ID = /^inb_[0-9a-hjkmnp-tv-z]{26}$/

describe('7. url, with a public base URL', () => {
  let k: ReceiptsKit
  beforeAll(async () => {
    k = await openReceiptsKit({ webhooks: { publicBaseUrl: 'https://crm.example.test' } })
  })
  afterAll(() => k.close())
  beforeEach(() => k.reset())

  const owner = (method: string, path: string, body?: unknown) => k.owner(method, path, body, SCOPES)

  it('is on create, get, list, update and rotate_url, and is the base, /in/ and the public id', async () => {
    const made = await owner('POST', BASE, { name: 'github', scheme: 'none' })
    expect(made.status).toBe(201)
    const url = (publicId: string) => `https://crm.example.test/in/${publicId}`
    expect(made.body.url).toBe(url(made.body.public_id))
    expect((await owner('GET', `${ONE}?id=${made.body.id}`)).body.url).toBe(url(made.body.public_id))
    expect((await owner('GET', `${ONE}?name=github`)).body.url).toBe(url(made.body.public_id))
    expect((await owner('GET', BASE)).body.data.map((r: any) => r.url)).toEqual([url(made.body.public_id)])
    const updated = await owner('PATCH', `${ONE}?name=github`, { event_id_header: 'X-Id' })
    expect(updated.body.url).toBe(url(made.body.public_id))
    const rotated = await owner('POST', `${ONE}/rotate-url?name=github`)
    expect(rotated.status).toBe(200)
    expect(rotated.body.public_id).not.toBe(made.body.public_id)
    expect(rotated.body.public_id).toMatch(PUBLIC_ID)
    expect(rotated.body.url).toBe(url(rotated.body.public_id))
    expect(rotated.body.previous_public_id).toBe(made.body.public_id)
    expect((await owner('GET', `${ONE}?name=github`)).body.url).toBe(url(rotated.body.public_id))
  })

  it('is not a stored column and is in no inbound_endpoint event image', async () => {
    const made = await owner('POST', BASE, { name: 'github', scheme: 'none' })
    await owner('PATCH', `${ONE}?name=github`, { event_id_header: 'X-Id' })
    await owner('POST', `${ONE}/rotate-url?name=github`)
    expect(Object.keys((await k.e.rows('inbound_endpoints'))[0]!)).not.toContain('url')
    const events = (await k.e.events()).filter((x: any) => String(x.type).startsWith('inbound_endpoint.'))
    expect(events.length).toBeGreaterThanOrEqual(3)
    for (const ev of events) {
      expect(JSON.stringify(ev.after)).not.toContain('"url"')
      expect(JSON.stringify(ev.before)).not.toContain('"url"')
      expect(JSON.stringify(ev.after) + JSON.stringify(ev.before)).not.toContain('/in/')
    }
    expect(made.body.url).toContain('/in/')
  })
})

describe('7. url, trailing slashes and no public base URL', () => {
  it('a trailing slash on the base is not doubled', async () => {
    const k = await openReceiptsKit({ webhooks: { publicBaseUrl: 'https://crm.example.test///' } })
    try {
      const made = await k.owner('POST', BASE, { name: 'github', scheme: 'none' }, SCOPES)
      expect(made.body.url).toBe(`https://crm.example.test/in/${made.body.public_id}`)
    } finally {
      await k.close()
    }
  })

  it('is null on every answer when the base URL is unset', async () => {
    const k = await openReceiptsKit()
    try {
      const made = await k.owner('POST', BASE, { name: 'github', scheme: 'none' }, SCOPES)
      expect(made.body).toHaveProperty('url', null)
      expect((await k.owner('GET', `${ONE}?name=github`, undefined, SCOPES)).body.url).toBeNull()
      expect((await k.owner('GET', BASE, undefined, SCOPES)).body.data[0].url).toBeNull()
      expect((await k.owner('PATCH', `${ONE}?name=github`, { event_id_header: 'X-Id' }, SCOPES)).body.url).toBeNull()
      expect((await k.owner('POST', `${ONE}/rotate-url?name=github`, undefined, SCOPES)).body.url).toBeNull()
    } finally {
      await k.close()
    }
  })
})
