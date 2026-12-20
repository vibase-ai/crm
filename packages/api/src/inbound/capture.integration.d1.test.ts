import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { memoryObjectStore, type ObjectStore } from '../objects/store.js'
import { openReceiptsKit, type ReceiptsKit } from '../test/receipts-kit.js'
import { SEED_AT } from '../test/engines.js'

// [[API1097]] groups 1 to 4: `inbound_webhooks.capture` ([[API1087]] D20, D22, D25, D27, D31) through the real Hono app on D1, as an agent holding only `inbound_webhooks:write`.
let k: ReceiptsKit
let store: ObjectStore
/** The barrier of the race cases: when armed, a `put` waits until `parties` calls have reached it. */
const barrier = { parties: 0, arrived: 0, release: null as null | (() => void), gate: null as null | Promise<void> }
const arm = (parties: number) => {
  barrier.parties = parties
  barrier.arrived = 0
  barrier.gate = new Promise<void>((resolve) => {
    barrier.release = resolve
  })
}
const disarm = () => {
  barrier.parties = 0
  barrier.gate = null
}
const racing = (): ObjectStore => {
  const inner = memoryObjectStore()
  return {
    ...inner,
    async put(key, body, opts) {
      await inner.put(key, body, opts)
      if (barrier.gate && key.endsWith('/body.md')) {
        barrier.arrived++
        if (barrier.arrived >= barrier.parties) barrier.release!()
        await barrier.gate
      }
    },
  }
}
beforeAll(async () => {
  store = racing()
  k = await openReceiptsKit({ objects: store })
})
afterAll(async () => {
  await k.close()
})
beforeEach(async () => {
  disarm()
  await k.reset()
})

const WRITE = ['inbound_webhooks:write']
const agent = (scopes = WRITE) => ({ as: 'agent' as const, scopes })
const PATH = '/api/v1/inbound-webhooks'
const capture = (id: string, body: unknown, who = agent()) => k.call(who, 'POST', `${PATH}/${id}/capture`, body)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const ADA = { email: 'ada@example.com', name: 'Ada Lovelace' }
const ANSWERS = [
  { name: 'Company', value: 'Acme' },
  { name: 'Interests', value: ['crm', 'agents'] },
]
const ok = (over: Record<string, unknown> = {}) => ({ form: 'Demo request', submitter: ADA, answers: ANSWERS, ...over })

async function receipt(name = 'tally'): Promise<{ id: string }> {
  const id = ((await k.e.rows('inbound_endpoints')).find((r) => r.name === name)?.id ??
    (await k.endpoint(name)).id) as string
  return k.receive(id, { body: '{"form":"x"}' })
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
const snapshot = async () => ({
  rows: Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await k.e.rows(t)).length] as const))),
  receipts: JSON.stringify(await k.e.rows('inbound_webhooks')),
  objects: await store.list(''),
})
/** The types of the events the capture's agent wrote: the endpoint's own creation and the receipts are the owner's and the endpoint agent's. */
const eventTypes = async () =>
  (await k.e.events()).filter((x: any) => x.actor_id === k.e.agentId).map((x: any) => x.type as string)

/** Runs `fn` after the unit's `n`th read batch of the next call: the plan read, the blocklist read and the unit's own reads are three. */
const afterReads = (n: number, fn: () => Promise<void>): void =>
  n <= 1 ? k.e.betweenPlanAndCommit(fn) : k.e.betweenPlanAndCommit(async () => afterReads(n - 1, fn))

describe('1. the unit writes the whole submission (D20, D22, D25, D31)', () => {
  it('writes the form, the contact, the thread, the message, the interaction, the sources and the link, as the calling agent', async () => {
    const r = await receipt()
    const res = await capture(r.id, ok())
    expect(res.status, res.text).toBe(200)
    expect(res.body).toMatchObject({ existing: false })
    const form = (await k.e.rows('forms')).find((f) => f.name === 'Demo request')!
    expect(form).toMatchObject({ intake: 'none', public_id: null, created_by: k.e.agentId })
    expect(res.body.form_id).toBe(form.id)

    const [message] = await k.e.rows('messages')
    const [thread] = await k.e.rows('threads')
    const [interaction] = await k.e.rows('interactions')
    expect(res.body).toMatchObject({ message_id: message!.id, thread_id: thread!.id, interaction_id: interaction!.id })
    expect(thread).toMatchObject({ channel: 'form', created_by: k.e.agentId })
    expect(message).toMatchObject({ channel: 'form', kind: 'message', created_by: k.e.agentId })
    expect(interaction).toMatchObject({
      kind: 'form_submission',
      origin: 'captured',
      channel: 'form',
      direction: 'inbound',
      created_by: k.e.agentId,
    })
    const [mSource] = await k.e.rows('message_sources')
    expect(mSource).toMatchObject({ form_id: form.id, connection_id: null, provider_message_id: r.id })
    const [tSource] = await k.e.rows('thread_sources')
    expect(tSource).toMatchObject({ form_id: form.id, provider_thread_id: 'email:ada@example.com' })
    const contacts = await k.e.rows('contacts')
    expect(contacts).toHaveLength(1)
    expect(contacts[0]).toMatchObject({ name: 'Ada Lovelace', created_by: k.e.agentId })
    expect((await k.e.rows('inbound_webhooks'))[0]).toMatchObject({ id: r.id, message_id: message!.id })

    // Events: the form's, the capture's, the receipt's; every actor is the calling agent.
    const events = await k.e.events()
    const types = events.filter((x: any) => x.actor_id === k.e.agentId).map((x: any) => x.type)
    expect(types.filter((t) => t === 'form.created')).toHaveLength(1)
    expect(types.filter((t) => t === 'agent.created')).toHaveLength(1)
    expect(types.filter((t) => t === 'inbound_webhook.captured')).toHaveLength(1)
    expect(types.indexOf('form.created')).toBeLessThan(types.indexOf('message.created'))
    expect(types.indexOf('message.created')).toBeLessThan(types.indexOf('inbound_webhook.captured'))
    expect(types.at(-1)).toBe('inbound_webhook.captured')
    const afterReceipt = events.filter(
      (x: any) => x.seq > events.find((y: any) => y.type === 'inbound_webhook.received')!.seq,
    )
    expect(afterReceipt.length).toBeGreaterThan(5)
    for (const ev of afterReceipt) expect(ev.actor_id, ev.type).toBe(k.e.agentId)
    const captured = events.find((x: any) => x.type === 'inbound_webhook.captured')!
    expect(captured.resource_id).toBe(r.id)
    expect(captured.before.message_id).toBeNull()
    expect(captured.after.message_id).toBe(message!.id)
  })

  it('messages.content answers the answers: original.json holds fields, body.md renders them as /f does', async () => {
    const r = await receipt()
    const res = await capture(r.id, ok())
    const content = await k.call(
      { as: 'user', scopes: ['messages:read'] },
      'GET',
      `/api/v1/messages/${res.body.message_id}/content`,
    )
    expect(content.status, content.text).toBe(200)
    expect(content.body.content).toBe('**Company:** Acme\n\n**Interests:** crm, agents\n')
    const message = (await k.e.rows('messages'))[0]!
    const original = JSON.parse(new TextDecoder().decode(await bytes(`${message.content_key}/v1/original.json`)))
    expect(original).toEqual({ fields: ANSWERS })
    expect(message.content_key).not.toContain(r.id)
  })

  it('a second capture names the form case-insensitively and trimmed: one form, one thread per address', async () => {
    const a = await receipt('tally')
    const b = await receipt('tally')
    const c = await receipt('tally')
    const first = await capture(a.id, ok())
    const second = await capture(b.id, ok({ form: '  demo REQUEST ' }))
    expect(second.status, second.text).toBe(200)
    expect(second.body.form_id).toBe(first.body.form_id)
    expect(second.body.thread_id).toBe(first.body.thread_id)
    expect(second.body.message_id).not.toBe(first.body.message_id)
    const third = await capture(c.id, ok({ submitter: { email: 'grace@example.com' } }))
    expect(third.body.form_id).toBe(first.body.form_id)
    expect(third.body.thread_id).not.toBe(first.body.thread_id)
    expect((await k.e.rows('forms')).filter((f) => f.intake === 'none')).toHaveLength(1)
    expect(await k.e.rows('threads')).toHaveLength(2)
    expect(await k.e.rows('messages')).toHaveLength(3)
    const types = await eventTypes()
    expect(types.filter((t) => t === 'form.created')).toHaveLength(1)
    expect(types.filter((t) => t === 'agent.created')).toHaveLength(1)
    expect(types.filter((t) => t === 'inbound_webhook.captured')).toHaveLength(3)
    // the form keeps the name as first written
    expect((await k.e.rows('forms')).find((f) => f.intake === 'none')!.name).toBe('Demo request')
  })

  it('a phone submitter, occurred_at and subject are honoured; the default subject is the form name and the default time the receipt arrival', async () => {
    const r = await receipt()
    const when = '2026-10-21T09:30:00.000Z'
    const res = await capture(
      r.id,
      ok({ submitter: { phone: '+1 (415) 555-0100' }, occurred_at: when, subject: 'Hello' }),
    )
    expect(res.status, res.text).toBe(200)
    expect((await k.e.rows('threads'))[0]!.subject).toBe('Hello')
    expect((await k.e.rows('interactions'))[0]!.occurred_at).toBe(when)
    expect((await k.e.rows('thread_sources'))[0]!.provider_thread_id).toBe('phone:+14155550100')
    const r2 = await receipt()
    const plain = await capture(r2.id, ok({ form: 'Other form' }))
    expect(plain.status, plain.text).toBe(200)
    const received = (await k.e.rows('inbound_webhooks')).find((x) => x.id === r2.id)!.received_at
    const thread = (await k.e.rows('threads')).find((t) => t.id === plain.body.thread_id)!
    expect(thread.subject).toBe('Other form')
    expect((await k.e.rows('interactions')).find((i) => i.id === plain.body.interaction_id)!.occurred_at).toBe(received)
  })
})

async function bytes(key: string): Promise<Uint8Array> {
  const got = await store.get(key)
  expect(got, key).not.toBeNull()
  return new Uint8Array(await new Response(got!.body).arrayBuffer())
}

describe('2. refusals write no row, no event and no object (D20, D27)', () => {
  const exact = (n: number) => 'x'.repeat(n)
  const sizeOf = (answers: unknown[]) => new TextEncoder().encode(JSON.stringify({ fields: answers })).byteLength
  /** One answer whose list value is as many 10,000-character strings and one shorter as make `original.json` exactly `target` bytes. */
  const originalOfSize = (target: number) => {
    const value: string[] = []
    for (;;) {
      const room = target - sizeOf([{ name: 'a', value: [...value, ''] }])
      const n = Math.min(10_000, room)
      value.push(exact(n))
      if (n === room) break
    }
    const answers = [{ name: 'a', value }]
    expect(sizeOf(answers)).toBe(target)
    expect(value.length).toBeLessThanOrEqual(50)
    return answers
  }

  it('names a missing form, submitter or answers', async () => {
    const r = await receipt()
    const before = await snapshot()
    for (const field of ['form', 'submitter', 'answers']) {
      const body: Record<string, unknown> = ok()
      delete body[field]
      const res = await capture(r.id, body)
      expect([...refusal(res), res.body.error.message]).toEqual([400, 'validation_error', `${field} is required`])
    }
    expect(await snapshot()).toEqual(before)
  })

  it('refuses each D27 cap just over, and accepts it exactly at', async () => {
    const over: [string, unknown][] = [
      ['201 answers', Array.from({ length: 201 }, (_, i) => ({ name: `n${i}`, value: 'v' }))],
      ['an empty name', [{ name: '', value: 'v' }]],
      ['a 257-character name', [{ name: exact(257), value: 'v' }]],
      ['a 10,001-character value', [{ name: 'a', value: exact(10_001) }]],
      ['a 10,001-character entry in a list', [{ name: 'a', value: [exact(10_001)] }]],
      ['a list of 51', [{ name: 'a', value: Array.from({ length: 51 }, () => 'v') }]],
      ['an original over 256 KiB', originalOfSize(256 * 1024 + 1)],
    ]
    const at: [string, unknown][] = [
      ['200 answers', Array.from({ length: 200 }, (_, i) => ({ name: `n${i}`, value: 'v' }))],
      ['a 1-character name', [{ name: 'a', value: 'v' }]],
      ['a 256-character name', [{ name: exact(256), value: 'v' }]],
      ['a 10,000-character value', [{ name: 'a', value: exact(10_000) }]],
      ['a list of 50', [{ name: 'a', value: Array.from({ length: 50 }, () => 'v') }]],
      ['an original of exactly 256 KiB', originalOfSize(256 * 1024)],
      ['answers: []', []],
    ]
    for (const [label, answers] of over) {
      const r = await receipt()
      const before = await snapshot()
      const res = await capture(r.id, ok({ answers }))
      expect([label, ...refusal(res)], res.text).toEqual([label, 400, 'validation_error'])
      expect(await snapshot(), label).toEqual(before)
    }
    for (const [label, answers] of at) {
      const r = await receipt()
      const res = await capture(r.id, ok({ answers, form: `Form ${label}` }))
      expect([label, res.status, res.text.slice(0, 200)]).toEqual([label, 200, res.text.slice(0, 200)])
    }
  })

  it('refuses a future occurred_at, an unknown receipt, a browser form of the name, a missing scope and a blocked sender', async () => {
    const r = await receipt()
    const before = await snapshot()
    const future = new Date(Date.now() + 86_400_000).toISOString()
    expect(refusal(await capture(r.id, ok({ occurred_at: future })))).toEqual([400, 'validation_error'])
    expect(refusal(await capture('0190b2c4-0000-7000-8000-000000000001', ok()))).toEqual([404, 'not_found'])
    expect(refusal(await capture(r.id, ok(), agent(['inbound_webhooks:read'])))).toEqual([403, 'insufficient_scope'])
    expect(refusal(await capture(r.id, ok({ submitter: { email: 'not an address' } })))).toEqual([
      400,
      'validation_error',
    ])
    expect(refusal(await capture(r.id, ok({ submitter: { email: 'a@b.test', phone: '+14155550100' } })))).toEqual([
      400,
      'validation_error',
    ])
    expect(refusal(await capture(r.id, ok({ form: '   ' })))).toEqual([400, 'validation_error'])
    await k.e.insert('blocked_senders', { kind: 'domain', value: 'evil.test' })
    expect(refusal(await capture(r.id, ok({ submitter: { email: 'spam@mail.evil.test' } })))).toEqual([
      409,
      'sender_blocked',
    ])
    expect(await snapshot()).toEqual(before)

    await k.e.insert('principals', { id: '0190b2c4-0000-7000-8000-0000000f0001', kind: 'agent', created_at: SEED_AT })
    await k.e.insert('agents', {
      id: '0190b2c4-0000-7000-8000-0000000f0001',
      name: 'Contact',
      scopes: [],
      disabled_at: null,
    })
    await k.e.insert('forms', {
      id: '0190b2c4-0000-7000-8000-0000000f0001',
      name: 'Contact',
      public_id: `frm_${'a'.repeat(26)}`,
      enabled: true,
      email_field: 'email',
      phone_field: null,
      name_field: null,
      consent_text: null,
    })
    const mid = await snapshot()
    for (const name of ['Contact', ' contact ']) {
      const res = await capture(r.id, ok({ form: name }))
      expect(refusal(res)).toEqual([409, 'form_name_exists'])
      expect(res.body.error.message).toContain('0190b2c4-0000-7000-8000-0000000f0001')
    }
    expect(await snapshot()).toEqual(mid)
  })
})

describe('3. concurrent and repeated captures of one receipt (D20, 1097.3)', () => {
  it('a second call answers existing: true with the first ids and writes nothing', async () => {
    const r = await receipt()
    const first = await capture(r.id, ok())
    const before = await snapshot()
    const again = await capture(
      r.id,
      ok({ form: 'Another form', submitter: { email: 'other@example.com' }, answers: [] }),
    )
    expect(again.status, again.text).toBe(200)
    expect(again.body).toEqual({ ...first.body, existing: true })
    expect(await snapshot()).toEqual(before)
  })

  it('two captures interleaved after both stored their objects leave one message, one interaction, one captured event and the winner own content, byte for byte', async () => {
    const r = await receipt()
    arm(2)
    const a = capture(r.id, ok({ answers: [{ name: 'Who', value: 'A' }] }))
    const b = capture(r.id, ok({ answers: [{ name: 'Who', value: 'B' }] }))
    const [ra, rb] = await Promise.all([a, b])
    disarm()
    expect([ra.status, rb.status], `${ra.text} ${rb.text}`).toEqual([200, 200])
    expect([ra.body.existing, rb.body.existing].sort()).toEqual([false, true])
    expect(ra.body.message_id).toBe(rb.body.message_id)
    expect(await k.e.rows('messages')).toHaveLength(1)
    expect(await k.e.rows('interactions')).toHaveLength(1)
    expect((await eventTypes()).filter((t) => t === 'inbound_webhook.captured')).toHaveLength(1)
    const winner = ra.body.existing ? rb : ra
    const letter = winner === ra ? 'A' : 'B'
    const message = (await k.e.rows('messages'))[0]!
    expect(message.id).toBe(winner.body.message_id)
    const original = JSON.parse(new TextDecoder().decode(await bytes(`${message.content_key}/v1/original.json`)))
    expect(original).toEqual({ fields: [{ name: 'Who', value: letter }] })
    expect(new TextDecoder().decode(await bytes(`${message.content_key}/v1/body.md`))).toBe(`**Who:** ${letter}\n`)
    // no object of the loser is left: the store holds the receipt's two objects and the winner's two
    const message_objects = (await store.list('orgs/')).filter((key) => key.includes('/messages/'))
    expect(message_objects).toEqual([`${message.content_key}/v1/body.md`, `${message.content_key}/v1/original.json`])
  })
})

describe('3b. the commit-time guard on the receipt (D20)', () => {
  it('a capture that commits between this one’s reads and its commit makes this one drift; its retry answers existing, deletes its own objects and leaves the winner’s', async () => {
    const r = await receipt()
    // The form exists and the two submitters differ, so nothing but the receipt's own guard stands between the two commits.
    expect((await capture((await receipt()).id, ok({ submitter: { email: 'first@example.com' } }))).status).toBe(200)
    let winner: Awaited<ReturnType<typeof capture>> | undefined
    afterReads(3, async () => {
      winner = await capture(
        r.id,
        ok({ submitter: { email: 'winner@example.com' }, answers: [{ name: 'Who', value: 'winner' }] }),
      )
    })
    const loser = await capture(
      r.id,
      ok({ submitter: { email: 'loser@example.com' }, answers: [{ name: 'Who', value: 'loser' }] }),
    )
    expect(winner!.status, winner!.text).toBe(200)
    expect(winner!.body.existing).toBe(false)
    expect(loser.status, loser.text).toBe(200)
    expect(loser.body).toEqual({ ...winner!.body, existing: true })
    const messages = await k.e.rows('messages')
    expect(messages).toHaveLength(2)
    expect(await k.e.rows('interactions')).toHaveLength(2)
    expect((await eventTypes()).filter((t) => t === 'inbound_webhook.captured')).toHaveLength(2)
    expect((await k.e.rows('contacts')).map((c) => c.id)).toHaveLength(2)
    const message = messages.find((m) => m.id === winner!.body.message_id)!
    expect(JSON.parse(new TextDecoder().decode(await bytes(`${message.content_key}/v1/original.json`)))).toEqual({
      fields: [{ name: 'Who', value: 'winner' }],
    })
    // the first capture's two objects and the winner's two: none of the loser's
    const messageObjects = (await store.list('orgs/')).filter((key) => key.includes('/messages/'))
    expect(messageObjects).toHaveLength(4)
    expect(messageObjects.filter((key) => key.startsWith(message.content_key as string))).toHaveLength(2)
  })

  it('a delete_body between the plan and the commit changes the receipt as read: the capture drifts and its retry captures it', async () => {
    const r = await receipt()
    afterReads(3, async () => {
      const res = await k.owner('POST', `${PATH}/${r.id}/delete-body`, undefined, ['inbound_webhooks:write'])
      expect(res.status, res.text).toBe(200)
    })
    const res = await capture(r.id, ok())
    expect(res.status, res.text).toBe(200)
    expect(res.body.existing).toBe(false)
    const captured = (await k.e.events()).find((x: any) => x.type === 'inbound_webhook.captured')!
    expect(captured.before.body_deleted_at).not.toBeNull()
    expect((await k.e.rows('inbound_webhooks'))[0]).toMatchObject({ message_id: res.body.message_id })
  })
})

describe('4. the form race (1092.17)', () => {
  it('two first captures of different receipts naming one new form, interleaved past plan: one form, one form.created, both submissions under it', async () => {
    const a = await receipt()
    const b = await receipt()
    // A's unit has planned a creation when B commits its own: after A's third read batch (plan, blocklist, unit reads).
    let second: Awaited<ReturnType<typeof capture>> | undefined
    afterReads(3, async () => {
      second = await capture(b.id, ok({ submitter: { email: 'grace@example.com' } }))
    })
    const first = await capture(a.id, ok())
    expect(second!.status, second!.text).toBe(200)
    expect(first.status, first.text).toBe(200)
    const forms = (await k.e.rows('forms')).filter((f) => f.intake === 'none')
    expect(forms).toHaveLength(1)
    expect(first.body.form_id).toBe(forms[0]!.id)
    expect(second!.body.form_id).toBe(forms[0]!.id)
    expect((await eventTypes()).filter((t) => t === 'form.created')).toHaveLength(1)
    expect((await eventTypes()).filter((t) => t === 'agent.created')).toHaveLength(1)
    const sources = await k.e.rows('message_sources')
    expect(sources).toHaveLength(2)
    for (const s of sources) expect(s.form_id).toBe(forms[0]!.id)
    for (const s of await k.e.rows('thread_sources')) expect(s.form_id).toBe(forms[0]!.id)
    // no row anywhere carries a form id that is not the one form: the principals are the seeded ones, the one form's and the agent of each identity
    expect((await k.e.rows('agents')).filter((x) => x.name === 'Demo request')).toHaveLength(1)
    expect(
      (await k.e.rows('principals')).filter((x) => x.kind === 'agent' && x.id === first.body.form_id),
    ).toHaveLength(1)
    expect(await k.e.rows('messages')).toHaveLength(2)
  })

  it('a browser form that takes the name between plan and commit is answered 409 form_name_exists by the retry, with nothing of ours written', async () => {
    const a = await receipt()
    const before = await snapshot()
    afterReads(3, async () => {
      await k.e.insert('principals', { id: '0190b2c4-0000-7000-8000-0000000f0002', kind: 'agent', created_at: SEED_AT })
      await k.e.insert('agents', {
        id: '0190b2c4-0000-7000-8000-0000000f0002',
        name: 'Demo request',
        scopes: [],
        disabled_at: null,
      })
      await k.e.insert('forms', {
        id: '0190b2c4-0000-7000-8000-0000000f0002',
        name: 'Demo request',
        public_id: `frm_${'b'.repeat(26)}`,
        enabled: true,
        email_field: 'email',
        phone_field: null,
        name_field: null,
        consent_text: null,
      })
    })
    const res = await capture(a.id, ok())
    expect(refusal(res), res.text).toEqual([409, 'form_name_exists'])
    const after = await snapshot()
    expect(after.rows).toEqual({
      ...before.rows,
      forms: before.rows.forms! + 1,
      principals: before.rows.principals! + 1,
      agents: before.rows.agents! + 1,
    })
    expect(after.objects).toEqual(before.objects)
  })
})
