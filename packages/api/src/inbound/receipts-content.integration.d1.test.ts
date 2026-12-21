import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openReceiptsKit, READ, type ReceiptsKit } from '../test/receipts-kit.js'

// [[API1091]] D13, D14 (groups 5 and 6): `content` reads the stored body and headers on demand; `delete_body` removes both objects and keeps the row.
let k: ReceiptsKit
beforeAll(async () => {
  k = await openReceiptsKit()
})
afterAll(async () => {
  await k.close()
})
beforeEach(async () => {
  await k.reset()
})

const PATH = '/api/v1/inbound-webhooks'
const content = (id: string, scopes = READ) => k.owner('GET', `${PATH}/${id}/content`, undefined, scopes)
const deleteBody = (id: string) => k.owner('POST', `${PATH}/${id}/delete-body`, undefined, ['inbound_webhooks:write'])
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const bodyEvents = async () => (await k.e.events()).filter((x: any) => x.type === 'inbound_webhook.body_deleted')

describe('5. content (D13)', () => {
  it('a JSON body is parsed into json, with the text and the stored headers; there is no form', async () => {
    const ep = await k.endpoint('github')
    const headers = { 'x-github-event': 'push', 'user-agent': 'GitHub-Hookshot/abc' }
    const r = await k.receive(ep.id, { body: '{"a":[1,2],"b":{"c":null}}', headers, contentType: 'application/json' })
    const res = await content(r.id)
    expect(res.status, res.text).toBe(200)
    expect(res.body).toEqual({
      content_type: 'application/json',
      headers,
      body: '{"a":[1,2],"b":{"c":null}}',
      json: { a: [1, 2], b: { c: null } },
    })
  })

  it('a +json type with a parameter is parsed too; a type that only looks like json is not', async () => {
    const ep = await k.endpoint('github')
    const a = await k.receive(ep.id, { body: '{"x":1}', contentType: 'application/vnd.api+json; charset=utf-8' })
    expect((await content(a.id)).body.json).toEqual({ x: 1 })
    const b = await k.receive(ep.id, { body: '{"x":1}', contentType: 'text/plain' })
    expect(await content(b.id)).toMatchObject({ body: { body: '{"x":1}', content_type: 'text/plain' } })
    expect((await content(b.id)).body).not.toHaveProperty('json')
  })

  it('a form-encoded body is parsed into form (a repeated name is a list, values are decoded); there is no json', async () => {
    const ep = await k.endpoint('tally')
    const r = await k.receive(ep.id, {
      body: 'a=1&b=2&b=3&c=%C3%A9&d=',
      contentType: 'application/x-www-form-urlencoded',
    })
    const res = await content(r.id)
    expect(res.body.form).toEqual({ a: '1', b: ['2', '3'], c: 'é', d: '' })
    expect(res.body.body).toBe('a=1&b=2&b=3&c=%C3%A9&d=')
    expect(res.body).not.toHaveProperty('json')
  })

  it('a text/plain body answers the body only, with its headers as stored', async () => {
    const ep = await k.endpoint('plain')
    const r = await k.receive(ep.id, { body: 'hello there', contentType: 'text/plain', headers: { 'x-a': '1' } })
    expect((await content(r.id)).body).toEqual({
      content_type: 'text/plain',
      headers: { 'x-a': '1' },
      body: 'hello there',
    })
  })

  it('the body text is byte-exact for a non-ASCII UTF-8 body, a leading byte order mark included', async () => {
    const ep = await k.endpoint('plain')
    const text = 'Grüße — 日本語 🎉 "quoted" \\ \n\ttabs'
    const a = await k.receive(ep.id, { body: text, contentType: 'text/plain' })
    expect((await content(a.id)).body.body).toBe(text)
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('bom')])
    const b = await k.receive(ep.id, { body: withBom, contentType: 'text/plain' })
    expect((await content(b.id)).body.body).toBe('﻿bom')
  })

  it('after delete_body the content is 410 body_deleted; an unknown receipt is 404; a row whose objects are missing is 404 content_unavailable', async () => {
    const ep = await k.endpoint('github')
    const r = await k.receive(ep.id)
    expect((await deleteBody(r.id)).status).toBe(200)
    expect(refusal(await content(r.id))).toEqual([410, 'body_deleted'])
    expect(refusal(await content('0190b2c4-0000-7000-8000-00000000dead'))).toEqual([404, 'not_found'])
    const lost = await k.receive(ep.id, { noObjects: true })
    expect(refusal(await content(lost.id))).toEqual([404, 'content_unavailable'])
  })
})

describe('6. delete_body (D14, 1091.3)', () => {
  it('deletes both objects, sets body_deleted_at, emits one inbound_webhook.body_deleted, and the row is still listed', async () => {
    const ep = await k.endpoint('github')
    const r = await k.receive(ep.id, { body: 'secret person data', contentType: 'text/plain', headers: { a: 'b' } })
    expect(await k.objects.list(r.keys.prefix)).toEqual([r.keys.body, r.keys.headers].sort())
    const res = await deleteBody(r.id)
    expect(res.status, res.text).toBe(200)
    expect(res.body).toMatchObject({ id: r.id, body_deleted_at: expect.any(String) })
    expect(await k.objects.list(r.keys.prefix)).toEqual([])
    const row = (await k.e.rows('inbound_webhooks'))[0]!
    expect(row.body_deleted_at).toBe(res.body.body_deleted_at)
    const evs = await bodyEvents()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ resource_type: 'inbound_webhook', resource_id: r.id, actor_id: k.e.userId })
    expect((evs[0]!.before as any).body_deleted_at).toBeNull()
    expect((evs[0]!.after as any).body_deleted_at).toBe(res.body.body_deleted_at)
    const listed = await k.owner('GET', PATH, undefined, ['inbound_webhooks:read_metadata'])
    expect(listed.body.data.map((x: any) => x.id)).toEqual([r.id])
  })

  it('a second call answers 200 with the row, writes no event and changes no row, and still removes an object left behind', async () => {
    const ep = await k.endpoint('github')
    const r = await k.receive(ep.id)
    const first = await deleteBody(r.id)
    const rowAfterFirst = (await k.e.rows('inbound_webhooks'))[0]
    const events = (await k.e.events()).length
    await k.objects.put(r.keys.body, 'left over')
    const second = await deleteBody(r.id)
    expect(second.status).toBe(200)
    expect(second.body).toEqual(first.body)
    expect(await bodyEvents()).toHaveLength(1)
    expect((await k.e.events()).length).toBe(events)
    expect((await k.e.rows('inbound_webhooks'))[0]).toEqual(rowAfterFirst)
    expect(await k.objects.list(r.keys.prefix)).toEqual([])
  })

  it('an unknown receipt is 404 and deletes nothing', async () => {
    const ep = await k.endpoint('github')
    const r = await k.receive(ep.id)
    expect(refusal(await deleteBody('0190b2c4-0000-7000-8000-00000000dead'))).toEqual([404, 'not_found'])
    expect(await k.objects.list(r.keys.prefix)).toHaveLength(2)
    expect(await bodyEvents()).toHaveLength(0)
  })
})
