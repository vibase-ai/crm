import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { UnitDriftError, uuidv7 } from '@vibase/storage'
import { r2ObjectStore } from '../objects/store.js'
import { AT, type ErasureKit } from '../test/erasure-kit.js'
import { allowDeletes, fakeR2Bucket } from '../test/objects.js'
import { RUN_AT, erase, interrupting, isCommit, openEngineKit, world, type World } from '../test/erasure-engine-kit.js'
import { runErasureObjects } from './engine.js'
import { countsOf } from './preview.js'

// [[API1097]] group 5 ([[API1087]] D28): an erasure that removes a captured message also removes the body and headers of the receipt it came from, clears the receipt's `message_id` (the foreign key would block the delete) and keeps the row.
let kit: ErasureKit
let w: World
beforeAll(async () => {
  kit = await openEngineKit()
}, 60_000)
afterAll(() => kit.close())

const ENDPOINT = '0190b2c4-0000-7000-8000-00000000e001'
let seeded = 0
async function endpoint() {
  await kit.e.insert('principals', { id: ENDPOINT, kind: 'agent', created_at: AT })
  await kit.e.insert('agents', { id: ENDPOINT, name: 'tally', scopes: [] })
  await kit.all(
    `insert into inbound_endpoints (id, name, public_id, scheme, agent_id, created_by, created_at, updated_at) values (?, 'tally', ?, 'none', ?, ?, ?, ?)`,
    ENDPOINT,
    `inb_${'a'.repeat(26)}`,
    ENDPOINT,
    ENDPOINT,
    AT,
    AT,
  )
}
/** A receipt row (and its two objects, unless `noObjects`) pointing at `messageId`. */
async function receipt(
  store: ReturnType<typeof r2ObjectStore>,
  messageId: string | null,
  over: { deleted?: boolean } = {},
) {
  seeded++
  const id = uuidv7()
  const prefix = `orgs/${kit.e.organizationId}/inbound/${ENDPOINT}/${id}`
  await store.put(`${prefix}/body`, `{"n":${seeded}}`)
  await store.put(`${prefix}/headers.json`, '{}')
  await kit.all(
    `insert into inbound_webhooks (id, endpoint_id, endpoint, verified, provider_event_id, content_type, size_bytes, received_at, body_deleted_at, message_id, storage_key, created_by, created_at, updated_at) values (?, ?, 'tally', 0, null, 'application/json', 10, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    ENDPOINT,
    AT,
    over.deleted ? AT : null,
    messageId,
    prefix,
    ENDPOINT,
    AT,
    AT,
  )
  return { id, prefix }
}
const row = async (id: string) => (await kit.all('select * from inbound_webhooks where id = ?', id))[0]!
const inbound = async () =>
  await kit.all('select * from events where type = ? order by seq', 'inbound_webhook.body_deleted')

let store: ReturnType<typeof r2ObjectStore>
let bucket: ReturnType<typeof fakeR2Bucket>
beforeEach(async () => {
  w = await world(kit)
  seeded = 0
  await endpoint()
  bucket = fakeR2Bucket()
  store = r2ObjectStore(bucket)
})

const finish = async (id: string) => {
  expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
  expect(
    await runErasureObjects(kit.e.binding as D1Binding, id, kit.definitions, store, {
      maxKeys: 1000,
      check: allowDeletes,
    }),
  ).toEqual({ phase: 'done' })
}

describe('5. an erasure reaches the receipt (D28)', () => {
  it('clears message_id, marks the body deleted, removes both objects and emits body_deleted; the row, the captured form, a never-captured receipt and another person’s receipt stay as they were', async () => {
    const mine = await receipt(store, w.formed.messageId)
    const never = await receipt(store, null)
    const foreign = await receipt(store, w.unrelated.messageId)
    const before = { never: await row(never.id), foreign: await row(foreign.id) }
    expect(await store.list('')).toHaveLength(6)
    const forms = (await kit.all('select * from forms')).length

    const c = await kit.classify(w.contact)
    expect(c.unless_kept.receipts).toEqual([mine.id])
    const preview = countsOf(c, kit.definitions)
    expect(preview.cleared.receipt_bodies).toBe(1)

    const id = await w.queue()
    await finish(id)

    const after = await row(mine.id)
    expect(after).toMatchObject({ id: mine.id, message_id: null, endpoint_id: ENDPOINT, storage_key: mine.prefix })
    expect(after.body_deleted_at).toBe(RUN_AT)
    // the engine's count is the preview's: exactly the receipts the run marked
    expect((await kit.all('select id from inbound_webhooks where body_deleted_at = ?', RUN_AT)).length).toBe(
      preview.cleared.receipt_bodies,
    )
    expect(await store.list(`${mine.prefix}/`)).toEqual([])
    expect(await store.list(`${never.prefix}/`)).toHaveLength(2)
    expect(await store.list(`${foreign.prefix}/`)).toHaveLength(2)
    expect(await row(never.id)).toEqual(before.never)
    expect(await row(foreign.id)).toEqual(before.foreign)
    expect(await kit.all('select id from messages where id = ?', w.formed.messageId)).toEqual([])
    expect((await kit.all('select * from forms')).length).toBe(forms)

    const events = await inbound()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ resource_id: mine.id, type: 'inbound_webhook.body_deleted' })
    expect(JSON.parse(events[0]!.before as string).message_id).toBe(w.formed.messageId)
    expect(JSON.parse(events[0]!.after as string)).toMatchObject({ message_id: null, body_deleted_at: RUN_AT })
  })

  it('a receipt whose body was already deleted is cleared too, keeping the time it was deleted', async () => {
    const done = await receipt(store, w.formed.messageId, { deleted: true })
    await finish(await w.queue())
    expect(await row(done.id)).toMatchObject({ message_id: null, body_deleted_at: AT })
  })

  it('drift: a delete_body that lands between the chunk’s read and its commit makes the chunk fail and write nothing, the next run clears it', async () => {
    const mine = await receipt(store, w.formed.messageId)
    const id = await w.queue()
    const { binding, state } = interrupting(kit, isCommit, async () => {
      await kit.all('update inbound_webhooks set body_deleted_at = ?, updated_at = ? where id = ?', AT, RUN_AT, mine.id)
    })
    await expect(erase(kit, id, {}, binding)).rejects.toBeInstanceOf(UnitDriftError)
    expect(state.fired).toBe(true)
    expect(await row(mine.id)).toMatchObject({ message_id: w.formed.messageId })
    expect((await kit.all('select id from messages where id = ?', w.formed.messageId)).length).toBe(1)
    await finish(id)
    expect(await row(mine.id)).toMatchObject({ message_id: null })
  })

  it('drift: a receipt captured onto a message of the erased thread between read and commit makes the chunk fail, and the next run clears it', async () => {
    const id = await w.queue()
    const late = await receipt(store, null)
    const { binding, state } = interrupting(kit, isCommit, async () => {
      await kit.all(
        'update inbound_webhooks set message_id = ?, updated_at = ? where id = ?',
        w.formed.messageId,
        RUN_AT,
        late.id,
      )
    })
    await expect(erase(kit, id, {}, binding)).rejects.toBeInstanceOf(UnitDriftError)
    expect(state.fired).toBe(true)
    await finish(id)
    expect(await row(late.id)).toMatchObject({ message_id: null, body_deleted_at: RUN_AT })
    expect(await store.list(`${late.prefix}/`)).toEqual([])
  })
})
