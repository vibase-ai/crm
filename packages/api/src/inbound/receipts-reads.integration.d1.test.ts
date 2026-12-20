import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openReceiptsKit, READ, READ_METADATA, WRITE, type ReceiptsKit } from '../test/receipts-kit.js'

// [[API1091]] D12 (groups 3 and 4): `list` and `get`, one case per filter over a seed that has a row to exclude for each, newest-first paging, and the scopes.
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
const T = (n: number) => new Date(`2026-10-2${n}T10:00:00.000Z`)
const list = (query = '', scopes: string[] = READ_METADATA) =>
  k.owner('GET', `${PATH}${query ? `?${query}` : ''}`, undefined, scopes)
const ids = (r: { body: any }) => r.body.data.map((x: any) => x.id)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]

/** Five receipts on three endpoints: each filter below has a row it must leave out. Returns them by label. */
async function seed() {
  const alpha = await k.endpoint('alpha')
  const bravo = await k.endpoint('bravo')
  const charlie = await k.endpoint('charlie')
  const r1 = await k.receive(alpha.id, { at: T(1), eventId: 'e1', verified: true })
  const r2 = await k.receive(alpha.id, { at: T(2), eventId: 'e2', verified: false })
  const r3 = await k.receive(bravo.id, { at: T(3), eventId: 'e3', verified: true })
  const r4 = await k.receive(bravo.id, { at: T(4), verified: false })
  const r5 = await k.receive(charlie.id, { at: T(5), eventId: 'e5', verified: true })
  const thread = await k.e.insert('threads', { channel: 'email', subject: 's' })
  const message = await k.e.insert('messages', {
    thread_id: thread.id,
    channel: 'email',
    kind: 'message',
    external_id: 'm@x',
    in_reply_to: null,
    occurred_at: '2026-10-22T09:00:00.000Z',
    preview: 'p',
    content_key: 'orgs/x/m',
    version: 1,
    retracted_at: null,
  })
  await k.e.update('inbound_webhooks', r3.id, { message_id: message.id })
  return { alpha, bravo, charlie, r1, r2, r3, r4, r5, message }
}

describe('3. list and get (D12)', () => {
  const cases: [name: string, query: (s: Awaited<ReturnType<typeof seed>>) => string, want: string[]][] = [
    ['endpoint eq', () => 'endpoint=alpha', ['r1', 'r2']],
    ['endpoint in', () => 'endpoint=in.(alpha,charlie)', ['r1', 'r2', 'r5']],
    ['verified eq true', () => 'verified=true', ['r1', 'r3', 'r5']],
    ['verified eq false', () => 'verified=false', ['r2', 'r4']],
    [
      'received_at range',
      () => `received_at=gte.${T(2).toISOString()}&received_at=lt.${T(4).toISOString()}`,
      ['r2', 'r3'],
    ],
    ['provider_event_id eq', () => 'provider_event_id=e2', ['r2']],
    ['message_id eq', (s) => `message_id=${s.message.id}`, ['r3']],
    ['message_id is null', () => 'message_id=is.null', ['r1', 'r2', 'r4', 'r5']],
  ]
  it.each(cases)('the %s filter selects exactly its rows', async (_name, query, want) => {
    const s = await seed()
    const r = await list(`${query(s)}&sort=received_at&order=asc`)
    expect(r.status, r.text).toBe(200)
    expect(ids(r)).toEqual(want.map((w) => (s as any)[w].id))
  })

  it('pages newest first across a page boundary: sort=received_at&order=desc, a cursor that carries on without repeating or skipping', async () => {
    const s = await seed()
    const page1 = await list('sort=received_at&order=desc&limit=2')
    expect(ids(page1)).toEqual([s.r5.id, s.r4.id])
    expect(page1.body.next_cursor).not.toBeNull()
    const page2 = await list(`sort=received_at&order=desc&limit=2&after=${page1.body.next_cursor}`)
    expect(ids(page2)).toEqual([s.r3.id, s.r2.id])
    const page3 = await list(`sort=received_at&order=desc&limit=2&after=${page2.body.next_cursor}`)
    expect(ids(page3)).toEqual([s.r1.id])
    expect(page3.body.next_cursor).toBeNull()
  })

  it('answers the record: no object key, no body, the received_at as stored', async () => {
    const s = await seed()
    const r = await k.owner('GET', `${PATH}/${s.r3.id}`, undefined, READ_METADATA)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({
      id: s.r3.id,
      endpoint_id: s.bravo.id,
      endpoint: 'bravo',
      verified: true,
      provider_event_id: 'e3',
      content_type: 'application/json',
      size_bytes: 11,
      received_at: T(3).toISOString(),
      body_deleted_at: null,
      message_id: s.message.id,
      created_by: s.bravo.id,
    })
    expect(Object.keys(r.body).sort()).toEqual(
      [
        'id',
        'endpoint_id',
        'endpoint',
        'verified',
        'provider_event_id',
        'content_type',
        'size_bytes',
        'received_at',
        'body_deleted_at',
        'message_id',
        'created_by',
        'created_at',
        'updated_at',
      ].sort(),
    )
    expect(r.text).not.toContain('orgs/')
  })

  it("a soft-deleted endpoint's receipts are still listed by its name, together with those of a new endpoint of the same name", async () => {
    const first = await k.endpoint('alpha')
    const a = await k.receive(first.id, { at: T(1) })
    expect((await k.owner('DELETE', `/meta/v1/inbound-endpoints/one?id=${first.id}`)).status).toBe(204)
    const second = await k.endpoint('alpha')
    const b = await k.receive(second.id, { at: T(2) })
    const r = await list('endpoint=alpha&sort=received_at&order=asc')
    expect(ids(r)).toEqual([a.id, b.id])
    expect(r.body.data.map((x: any) => x.endpoint_id)).toEqual([first.id, second.id])
    expect(ids(await list(`endpoint_id=${second.id}`))).toEqual([b.id])
  })

  it('get of an unknown id is 404, and of a malformed one too', async () => {
    await seed()
    expect(
      refusal(await k.owner('GET', `${PATH}/0190b2c4-0000-7000-8000-00000000dead`, undefined, READ_METADATA)),
    ).toEqual([404, 'not_found'])
    expect(refusal(await k.owner('GET', `${PATH}/nope`, undefined, READ_METADATA))).toEqual([404, 'not_found'])
  })

  it('no operation creates a receipt: the write program is reached only by the ingress, which is a route and not an operation ([[API1096]])', async () => {
    const r = await k.owner('POST', PATH, {}, [...READ, ...WRITE])
    expect([404, 405]).toContain(r.status)
  })
})
