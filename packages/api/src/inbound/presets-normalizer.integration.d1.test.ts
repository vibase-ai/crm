import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { memoryObjectStore, type ObjectStore } from '../objects/store.js'
import { openReceiptsKit, type ReceiptsKit } from '../test/receipts-kit.js'
import { presetConnector } from '../test/preset-connectors.js'

// [[API1093]] group 6 (D20, D27, D33; 1093.4, 1093.5): `inbound_webhooks.capture` derives the form, the submitter and the answers from the stored body through the endpoint's integration's normalizer, on the real app and D1.
const preset = presetConnector()
let k: ReceiptsKit
let store: ObjectStore
beforeAll(async () => {
  store = memoryObjectStore()
  k = await openReceiptsKit({ objects: store, connectors: [preset.connector] })
})
afterAll(async () => {
  await k.close()
})
beforeEach(async () => {
  await k.reset()
  preset.controls.calls.length = 0
})

const PATH = '/api/v1/inbound-webhooks'
const agent = { as: 'agent' as const, scopes: ['inbound_webhooks:write'] }
const capture = (id: string, body: unknown = {}) => k.call(agent, 'POST', `${PATH}/${id}/capture`, body)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const ADA = { email: 'ada@example.com', name: 'Ada Lovelace' }
const DELIVERY = {
  form: 'Demo request',
  email: 'ada@example.com',
  name: 'Ada Lovelace',
  answers: [
    { name: 'Company', value: 'Acme' },
    { name: 'Interests', value: ['crm', 'agents'] },
  ],
}

const endpointOf = async (name: string, integration: string | null) => {
  const r = await k.owner(
    'POST',
    '/meta/v1/inbound-endpoints',
    integration === null ? { name, scheme: 'none' } : { name, integration, signed: false },
  )
  if (r.status !== 201) throw new Error(`endpoint ${r.status} ${r.text}`)
  return r.body.id as string
}
const delivery = async (
  integration: string | null,
  body: unknown = DELIVERY,
  name = `ep-${integration ?? 'plain'}`,
) => {
  const existing = (await k.e.rows('inbound_endpoints')).find((r) => r.name === name)?.id as string | undefined
  const id = existing ?? (await endpointOf(name, integration))
  return k.receive(id, { body: typeof body === 'string' ? body : JSON.stringify(body) })
}
const TABLES = [
  'forms',
  'principals',
  'agents',
  'contacts',
  'identities',
  'threads',
  'messages',
  'interactions',
  'interaction_participants',
  'message_sources',
  'thread_sources',
  'events',
]
const world = async () => ({
  rows: Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await k.e.rows(t)).length] as const))),
  receipts: JSON.stringify(await k.e.rows('inbound_webhooks')),
  objects: await store.list(''),
})
async function bytes(key: string): Promise<Uint8Array> {
  const got = await store.get(key)
  expect(got, key).not.toBeNull()
  return new Uint8Array(await new Response(got!.body).arrayBuffer())
}
const originalOf = async (messageId: string) => {
  const message = (await k.e.rows('messages')).find((m) => m.id === messageId)!
  return JSON.parse(new TextDecoder().decode(await bytes(`${message.content_key}/v1/original.json`)))
}

describe('all three omitted: the normalizer derives them and the capture is #1097’s', () => {
  it('captures the derived form, submitter and answers, as the calling agent, and the normalizer read the stored body', async () => {
    const r = await delivery('acme-cb')
    const res = await capture(r.id)
    expect(res.status, res.text).toBe(200)
    expect(res.body).toMatchObject({ existing: false })
    expect(res.body.truncated).toBeUndefined()
    const form = (await k.e.rows('forms')).find((f) => f.name === 'Demo request')!
    expect(form).toMatchObject({ intake: 'none', created_by: k.e.agentId })
    expect(res.body.form_id).toBe(form.id)
    const [contact] = await k.e.rows('contacts')
    expect(contact).toMatchObject({ name: 'Ada Lovelace' })
    expect((await k.e.rows('identities')).map((i) => i.value)).toContain('ada@example.com')
    expect(await originalOf(res.body.message_id)).toEqual({ fields: DELIVERY.answers })
    expect((await k.e.rows('inbound_webhooks'))[0]).toMatchObject({ message_id: res.body.message_id })
    // the normalizer was given D13's read of the stored body
    expect(preset.controls.calls).toHaveLength(1)
    expect(preset.controls.calls[0]).toMatchObject({
      kind: 'normalize',
      integration: 'acme-cb',
      body: JSON.stringify(DELIVERY),
    })
    // the capture's events are #1097's: the form, the contact, the interaction and the receipt's
    const types = (await k.e.events()).filter((e: any) => e.actor_id === k.e.agentId).map((e: any) => e.type)
    expect(types).toContain('inbound_webhook.captured')
    expect(types).toContain('form.created')
  })

  it('a second capture of the same receipt is existing: true and runs no normalizer', async () => {
    const r = await delivery('acme-cb')
    const first = await capture(r.id)
    preset.controls.calls.length = 0
    const again = await capture(r.id)
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ existing: true, message_id: first.body.message_id })
    expect(preset.controls.calls).toEqual([])
  })
})

describe('each explicit field wins over the derived one', () => {
  it('an explicit form, submitter or answers replaces only that field', async () => {
    const r1 = await delivery('acme-cb')
    const a = await capture(r1.id, { form: 'Explicit form' })
    expect(a.status, a.text).toBe(200)
    expect((await k.e.rows('forms')).map((f) => f.name)).toEqual(['Explicit form'])
    expect(await originalOf(a.body.message_id)).toEqual({ fields: DELIVERY.answers })

    const r2 = await delivery('acme-cb', { ...DELIVERY, form: 'Second' })
    const b = await capture(r2.id, { submitter: { email: 'grace@example.com' } })
    expect(b.status, b.text).toBe(200)
    expect((await k.e.rows('identities')).map((i) => i.value)).toEqual(
      expect.arrayContaining(['ada@example.com', 'grace@example.com']),
    )
    const thread = (await k.e.rows('threads')).find((t) => t.id === b.body.thread_id)!
    expect(thread.subject).toBe('Second')
    const [grace] = (await k.e.rows('identities')).filter((i) => i.value === 'grace@example.com')
    expect(grace).toBeDefined()

    const r3 = await delivery('acme-cb', { ...DELIVERY, form: 'Third' })
    const c = await capture(r3.id, { answers: [{ name: 'Own', value: 'mine' }] })
    expect(c.status, c.text).toBe(200)
    expect(await originalOf(c.body.message_id)).toEqual({ fields: [{ name: 'Own', value: 'mine' }] })
  })

  it('all three explicit: the normalizer is never run, even for an integration that is not installed', async () => {
    const r = await delivery('acme-cb')
    await k.e.d1!.prepare("update inbound_endpoints set integration = 'retired'").run()
    const res = await capture(r.id, { form: 'F', submitter: ADA, answers: [] })
    expect(res.status, res.text).toBe(200)
    expect(preset.controls.calls).toEqual([])
  })
})

describe('a field neither given nor derived (1093.4)', () => {
  it('is 400 naming it, and the capture writes nothing', async () => {
    const r = await delivery('acme-cb', { mode: 'only_answers' })
    const r2 = await delivery('acme-cb', { mode: 'no_answers' }, 'other')
    const before = await world()
    const noForm = await capture(r.id)
    expect([...refusal(noForm), noForm.body.error.message]).toEqual([400, 'validation_error', 'form is required'])
    const noSubmitter = await capture(r.id, { form: 'F' })
    expect([...refusal(noSubmitter), noSubmitter.body.error.message]).toEqual([
      400,
      'validation_error',
      'submitter is required',
    ])
    const noAnswers = await capture(r2.id)
    expect([...refusal(noAnswers), noAnswers.body.error.message]).toEqual([
      400,
      'validation_error',
      'answers is required',
    ])
    expect(await world()).toEqual(before)
  })
})

describe('no normalizer, not installed, deleted body', () => {
  it('no integration: the three stay required (1097.2), and the normalizer is not asked', async () => {
    const r = await delivery(null)
    for (const field of ['form', 'submitter', 'answers']) {
      const body: Record<string, unknown> = { form: 'F', submitter: ADA, answers: [] }
      delete body[field]
      const res = await capture(r.id, body)
      expect([...refusal(res), res.body.error.message]).toEqual([400, 'validation_error', `${field} is required`])
    }
    expect(preset.controls.calls).toEqual([])
  })

  it('an integration with no normalizer: the three stay required', async () => {
    const r = await delivery('acme-bare')
    const res = await capture(r.id, { form: 'F', submitter: ADA })
    expect([...refusal(res), res.body.error.message]).toEqual([400, 'validation_error', 'answers is required'])
    expect((await capture(r.id)).body.error.message).toBe('form is required')
  })

  it('an integration that is not installed is 409 integration_not_installed and writes nothing', async () => {
    const r = await delivery('acme-cb')
    await k.e.d1!.prepare("update inbound_endpoints set integration = 'retired'").run()
    const before = await world()
    const res = await capture(r.id)
    expect(refusal(res)).toEqual([409, 'integration_not_installed'])
    expect(res.body.error.message).toContain('retired')
    expect(await world()).toEqual(before)
  })

  it('a retried derived capture answers existing: true after its integration is removed (1093.20)', async () => {
    const r = await delivery('acme-cb')
    const first = await capture(r.id)
    expect(first.status, first.text).toBe(200)
    await k.e.d1!.prepare("update inbound_endpoints set integration = 'retired'").run()
    const again = await capture(r.id)
    expect(again.status, again.text).toBe(200)
    expect(again.body).toMatchObject({ existing: true, message_id: first.body.message_id })
  })

  it('a deleted body is 410 body_deleted and writes nothing; explicit fields still capture it (1097.4); a captured receipt answers existing', async () => {
    const r = await delivery('acme-cb')
    const del = await k.owner('POST', `${PATH}/${r.id}/delete-body`, undefined, ['inbound_webhooks:write'])
    expect(del.status, del.text).toBe(200)
    const before = await world()
    const res = await capture(r.id)
    expect(refusal(res)).toEqual([410, 'body_deleted'])
    expect(await world()).toEqual(before)
    expect(preset.controls.calls).toEqual([])
    const explicit = await capture(r.id, { form: 'F', submitter: ADA, answers: [] })
    expect(explicit.status, explicit.text).toBe(200)
    const again = await capture(r.id)
    expect(again.status).toBe(200)
    expect(again.body.existing).toBe(true)
  })

  it('an unknown receipt is 404 before the integration is looked at', async () => {
    const res = await capture('01990000-0000-7000-8000-000000000000')
    expect(refusal(res)).toEqual([404, 'not_found'])
  })
})

describe('422 normalize_failed (1093.5)', () => {
  const faults = ['throw', 'bad_answers', 'bad_submitter', 'bad_entry', 'bad_email', 'bad_form'] as const
  for (const mode of faults)
    it(`${mode}: 422 normalize_failed with no content in the message, and no message, thread, form, interaction, contact or receipt change`, async () => {
      const r = await delivery('acme-cb', { mode })
      const before = await world()
      const res = await capture(r.id)
      expect(refusal(res), mode).toEqual([422, 'normalize_failed'])
      expect(res.text).not.toContain('ada@example.com')
      expect(res.text).not.toContain('not an email')
      expect(await world()).toEqual(before)
      expect((await k.e.rows('inbound_webhooks'))[0]!.message_id).toBeNull()
    })

  it('the same receipt can be captured with explicit fields after a failed derivation', async () => {
    const r = await delivery('acme-cb', { mode: 'throw' })
    expect((await capture(r.id)).status).toBe(422)
    const ok = await capture(r.id, { form: 'F', submitter: ADA, answers: [] })
    expect(ok.status, ok.text).toBe(200)
  })
})

describe('output over D27’s caps is cut (D27, 1093.5)', () => {
  it('cuts values, list lengths, names and entries past 200, and answers truncated: true', async () => {
    const r = await delivery('acme-cb', { mode: 'big' })
    const res = await capture(r.id)
    expect(res.status, res.text).toBe(200)
    expect(res.body.truncated).toBe(true)
    const { fields } = await originalOf(res.body.message_id)
    expect(fields).toHaveLength(200)
    expect(fields[0].name).toHaveLength(256)
    expect(fields[0].value).toHaveLength(10_000)
    expect(fields[1].value).toHaveLength(50)
    expect(fields[199].name).toBe('Q197')
    expect(new TextEncoder().encode(JSON.stringify({ fields })).byteLength).toBeLessThanOrEqual(256 * 1024)
  })

  it('output that fits is not flagged', async () => {
    const r = await delivery('acme-cb')
    expect((await capture(r.id)).body.truncated).toBeUndefined()
  })
})

describe('the scope', () => {
  it('capture still needs inbound_webhooks:write, and the normalizer path needs nothing more', async () => {
    const r = await delivery('acme-cb')
    const noScope = await k.call(
      { as: 'agent', scopes: ['inbound_webhooks:read'] },
      'POST',
      `${PATH}/${r.id}/capture`,
      {},
    )
    expect(noScope.status).toBe(403)
    expect(preset.controls.calls).toEqual([])
  })
})
