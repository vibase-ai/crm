import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError } from '@vibase/storage'
import { ApiError } from '../errors.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, SEED_AT, type Engine } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { findOrCreateCapturedForm } from './captured-form.js'

// [[API1092]] D31 (1092.2 to 1092.5): captured forms (`intake = 'none'`) and the find-or-create program, on D1. The program is dormant (nothing in production creates a captured form
// until [[API1097]]): these tests drive it through its exported prepared operation, the seam 1092.10 records.
let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  app = createApp({ storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
})

const BOTH = ['forms:read', 'forms:write']
const call = async (method: string, path: string, body?: unknown) => {
  const token = mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: BOTH,
    kind: 'user',
  })
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const PATH = '/meta/v1/forms'
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]

let seeded = 0
const seedAgent = async (id: string, name: string, disabled = false) => {
  await e.insert('principals', { id, kind: 'agent', created_at: SEED_AT })
  await e.insert('agents', { id, name, scopes: [], disabled_at: disabled ? SEED_AT : null })
}
/** A browser form as stored (what `forms.create` leaves), inserted directly. */
const seedBrowser = async (over: Record<string, unknown> = {}) => {
  seeded++
  const id = (over.id as string | undefined) ?? `0190b2c4-0000-7000-8000-0000000f${String(seeded).padStart(4, '0')}`
  await seedAgent(id, (over.name as string | undefined) ?? `Browser ${seeded}`)
  await e.insert('forms', {
    id,
    name: `Browser ${seeded}`,
    public_id: `frm_${String(seeded).padStart(26, '0').replace(/0/g, 'a')}`,
    enabled: true,
    email_field: 'email',
    phone_field: null,
    name_field: 'name',
    consent_text: null,
    ...over,
  })
  return id
}
/** A captured form as the program leaves it, inserted directly (setup for the cases that are not the program's own). */
const seedCaptured = async (over: Record<string, unknown> = {}) => {
  seeded++
  const id = (over.id as string | undefined) ?? `0190b2c4-0000-7000-8000-0000000c${String(seeded).padStart(4, '0')}`
  await seedAgent(id, (over.name as string | undefined) ?? `Captured ${seeded}`)
  await e.insert('forms', {
    id,
    name: `Captured ${seeded}`,
    intake: 'none',
    public_id: null,
    enabled: true,
    email_field: null,
    phone_field: null,
    name_field: null,
    consent_text: null,
    challenge: 'none',
    ...over,
  })
  return id
}
const counts = async () => ({
  principals: (await e.rows('principals')).length,
  agents: (await e.rows('agents')).length,
  forms: (await e.rows('forms')).length,
  events: (await e.events()).length,
})
const types = async (since = 0) => (await e.events()).slice(since).map((x: any) => x.type)
const run = (name: string, as: 'user' | 'agent' = 'agent') => e.run(findOrCreateCapturedForm(e.env({ as }), name), as)
const errorOf = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (err) {
    return err
  }
  return null
}

describe('the form answer (1092.5)', () => {
  it('get and list carry intake on both kinds, a captured form answers its nulls, and list filters intake', async () => {
    const browser = await seedBrowser()
    const captured = await seedCaptured({ name: 'Demo request' })
    const b = await call('GET', `${PATH}/${browser}`)
    expect(b.status).toBe(200)
    expect(b.body).toMatchObject({ id: browser, intake: 'browser' })
    expect(b.body.public_id).toMatch(/^frm_/)
    const c = await call('GET', `${PATH}/${captured}`)
    expect(c.status).toBe(200)
    expect(c.body).toMatchObject({
      id: captured,
      intake: 'none',
      public_id: null,
      email_field: null,
      phone_field: null,
      name_field: null,
      consent_text: null,
      challenge: 'none',
      enabled: true,
      allowed_origins: [],
    })
    const all = await call('GET', PATH)
    expect(all.body.data.map((f: any) => [f.id, f.intake]).sort()).toEqual(
      [
        [browser, 'browser'],
        [captured, 'none'],
      ].sort(),
    )
    const none = await call('GET', `${PATH}?intake=none`)
    expect(none.body.data.map((f: any) => f.id)).toEqual([captured])
    const browsers = await call('GET', `${PATH}?intake=browser`)
    expect(browsers.body.data.map((f: any) => f.id)).toEqual([browser])
  })

  it('forms.create takes no intake: 400 validation_error, nothing written', async () => {
    const before = await counts()
    const r = await call('POST', PATH, { name: 'Site', intake: 'none' })
    expect(refusal(r)).toEqual([400, 'validation_error'])
    expect(await counts()).toEqual(before)
    const ok = await call('POST', PATH, { name: 'Site' })
    expect(ok.status).toBe(201)
    expect(ok.body.intake).toBe('browser')
  })
})

describe('forms.update and delete on a captured form (D31, 1092.4)', () => {
  it('renames it (agent.updated then form.updated) and the agent follows', async () => {
    const id = await seedCaptured({ name: 'Demo request' })
    const before = (await e.events()).length
    const r = await call('PATCH', `${PATH}/${id}`, { name: 'Demo requests' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ id, name: 'Demo requests', intake: 'none' })
    expect(await types(before)).toEqual(['agent.updated', 'form.updated'])
    expect((await e.rows('agents')).find((a) => a.id === id)!.name).toBe('Demo requests')
  })

  it('deletes it and disables its agent', async () => {
    const id = await seedCaptured({ name: 'Demo request' })
    const before = (await e.events()).length
    const r = await call('DELETE', `${PATH}/${id}`)
    expect(r.status).toBe(204)
    expect(await types(before)).toEqual(['agent.updated', 'form.deleted'])
    expect((await e.rows('agents')).find((a) => a.id === id)!.disabled_at).not.toBeNull()
    expect((await e.rows('forms')).find((f) => f.id === id)!.deleted_at).not.toBeNull()
  })

  it.each([
    ['enabled', false],
    ['email_field', 'email'],
    ['phone_field', 'phone'],
    ['name_field', 'name'],
    ['consent_text', 'I agree'],
    ['challenge', 'turnstile'],
    ['allowed_origins', ['https://a.test']],
  ])('refuses %s with 400 and writes nothing', async (field, value) => {
    const id = await seedCaptured({ name: 'Demo request' })
    const before = await counts()
    const stored = (await e.rows('forms')).find((f) => f.id === id)
    const r = await call('PATCH', `${PATH}/${id}`, { [field]: value })
    expect(refusal(r)).toEqual([400, 'validation_error'])
    expect(r.body.error.message).toContain(field)
    expect(await counts()).toEqual(before)
    expect((await e.rows('forms')).find((f) => f.id === id)).toEqual(stored)
    expect(await e.rows('form_allowed_origins')).toEqual([])
  })

  it('refuses a mixed body (a rename with a refused field) whole', async () => {
    const id = await seedCaptured({ name: 'Demo request' })
    const r = await call('PATCH', `${PATH}/${id}`, { name: 'Other', enabled: false })
    expect(refusal(r)).toEqual([400, 'validation_error'])
    expect((await e.rows('forms')).find((f) => f.id === id)!.name).toBe('Demo request')
  })

  it('still updates a browser form as before', async () => {
    const id = await seedBrowser()
    const r = await call('PATCH', `${PATH}/${id}`, { enabled: false, challenge: 'turnstile', phone_field: 'phone' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ enabled: false, challenge: 'turnstile', phone_field: 'phone', intake: 'browser' })
  })
})

describe('the find-or-create program, the write (D31, 1092.2, 1092.3)', () => {
  it('on an empty database creates one none form and its keyless agent, both events in the unit, by the calling agent, the name trimmed', async () => {
    expect(await counts()).toMatchObject({ forms: 0, events: 0 })
    const before = await counts()
    const out = await run('  Demo request  ')
    expect(out.value.created).toBe(true)
    const after = await counts()
    expect(after.forms).toBe(1)
    expect(after.agents).toBe(before.agents + 1)
    expect(after.principals).toBe(before.principals + 1)
    const form = (await e.rows('forms'))[0]!
    expect(form).toMatchObject({
      id: out.value.id,
      name: 'Demo request',
      intake: 'none',
      public_id: null,
      enabled: true,
      email_field: null,
      phone_field: null,
      name_field: null,
      consent_text: null,
      challenge: 'none',
      created_by: e.agentId,
      deleted_at: null,
    })
    const agent = (await e.rows('agents')).find((a) => a.id === out.value.id)!
    expect(agent).toMatchObject({
      name: 'Demo request',
      scopes: [],
      disabled_at: null,
      created_by: e.agentId,
      auth_provider: null,
      auth_subject: null,
      auth_client_id: null,
    })
    expect((await e.rows('principals')).find((p) => p.id === out.value.id)?.kind).toBe('agent')
    const made = (await e.events()).slice(before.events)
    expect(made.map((x: any) => x.type)).toEqual(['agent.created', 'form.created'])
    expect(made.map((x: any) => x.actor_id)).toEqual([e.agentId, e.agentId])
    expect(made.map((x: any) => x.resource_id)).toEqual([out.value.id, out.value.id])
    expect(made[1]!.after).toMatchObject({ id: out.value.id, name: 'Demo request', intake: 'none', public_id: null })
    expect(out.events.map((x) => x.type)).toEqual(['agent.created', 'form.created'])
  })

  it('a second call with " demo REQUEST " reuses it, the stored name unchanged, and writes nothing', async () => {
    const first = await run('Demo request')
    const before = await counts()
    const again = await run(' demo REQUEST ')
    expect(again.value).toEqual({ id: first.value.id, created: false })
    expect(await counts()).toEqual(before)
    expect((await e.rows('forms'))[0]!.name).toBe('Demo request')
    expect(again.events).toEqual([])
  })

  it('does not reuse a deleted captured form of that name: a new one is made', async () => {
    const first = await run('Demo request')
    expect((await call('DELETE', `${PATH}/${first.value.id}`)).status).toBe(204)
    const again = await run('Demo request')
    expect(again.value.created).toBe(true)
    expect(again.value.id).not.toBe(first.value.id)
    const live = (await e.rows('forms')).filter((f) => f.deleted_at === null)
    expect(live.map((f) => f.id)).toEqual([again.value.id])
  })

  it('folds ASCII only: É and é are two names', async () => {
    const a = await run('Événement')
    const b = await run('événement')
    expect(a.value.id).not.toBe(b.value.id)
    expect((await e.rows('forms')).length).toBe(2)
  })

  it('the form it makes is a form the API reads', async () => {
    const out = await run('Demo request')
    const got = await call('GET', `${PATH}/${out.value.id}`)
    expect(got.body).toMatchObject({ intake: 'none', public_id: null, name: 'Demo request' })
  })
})

describe('the find-or-create program, the refusals and the race (D31, 1092.3)', () => {
  it('a live browser form of the name answers 409 form_name_exists naming it, nothing written (any case)', async () => {
    const browser = await seedBrowser({ name: 'Contact' })
    const before = await counts()
    for (const name of ['Contact', ' contact ']) {
      const err = await errorOf(run(name))
      expect(err).toBeInstanceOf(ApiError)
      expect([(err as ApiError).status, (err as ApiError).code]).toEqual([409, 'form_name_exists'])
      expect((err as ApiError).message).toContain(browser)
    }
    expect(await counts()).toEqual(before)
  })

  it('a deleted browser form of the name does not block it', async () => {
    await seedBrowser({ name: 'Contact', deleted_at: SEED_AT })
    expect((await run('Contact')).value.created).toBe(true)
  })

  it('names empty after trimming, or over 200 characters, are 400 before anything is read', async () => {
    const before = await counts()
    for (const name of ['', '   ', '\t\n', 'x'.repeat(201), ` ${'x'.repeat(201)} `]) {
      const err = await errorOf(Promise.resolve().then(() => run(name)))
      expect([name.length, (err as ApiError)?.status, (err as ApiError)?.code]).toEqual([
        name.length,
        400,
        'validation_error',
      ])
    }
    expect((await run('x'.repeat(200))).value.created).toBe(true)
    expect((await run(` ${'y'.repeat(200)} `)).value.created).toBe(true)
    expect(await counts()).toMatchObject({ forms: before.forms + 2 })
  })

  it('two concurrent first creations of one name end on one form with one form.created', async () => {
    let second: Awaited<ReturnType<typeof run>> | undefined
    e.betweenPlanAndCommit(async () => {
      second = await run('Demo request')
    })
    const first = await run('demo request')
    expect(second!.value.created).toBe(true)
    // the first planned "absent", the second committed in between: the first reads the second's row and writes nothing
    expect(first.value).toEqual({ id: second!.value.id, created: false })
    expect((await e.rows('forms')).filter((f) => f.deleted_at === null)).toHaveLength(1)
    expect((await e.rows('agents')).filter((a) => a.name === 'Demo request')).toHaveLength(1)
    expect(await types()).toEqual(['agent.created', 'form.created'])
  })

  it('a race against a browser form created in between ends 409, nothing of ours written', async () => {
    const before = await counts()
    let browser = ''
    e.betweenPlanAndCommit(async () => {
      browser = await seedBrowser({ name: 'Contact' })
    })
    const drifted = await errorOf(run('contact'))
    expect(drifted).toBeInstanceOf(UnitDriftError)
    expect(await counts()).toEqual({
      principals: before.principals + 1,
      agents: before.agents + 1,
      forms: before.forms + 1,
      events: before.events,
    })
    // the caller's retry plans again and sees the browser form
    const err = await errorOf(run('contact'))
    expect([(err as ApiError)?.status, (err as ApiError)?.code]).toEqual([409, 'form_name_exists'])
    expect((err as ApiError).message).toContain(browser)
    expect(await counts()).toEqual({
      principals: before.principals + 1,
      agents: before.agents + 1,
      forms: before.forms + 1,
      events: before.events,
    })
  })

  it('drift: a reused captured form deleted between plan and commit is not answered as live', async () => {
    const id = await seedCaptured({ name: 'Demo request' })
    e.betweenPlanAndCommit(async () => {
      await e.update('forms', id, { deleted_at: SEED_AT })
    })
    const err = await errorOf(run('Demo request'))
    expect(err).toBeInstanceOf(UnitDriftError)
    expect((await e.rows('forms')).filter((f) => f.deleted_at === null)).toHaveLength(0)
    // the retry plans again, finds nothing live and creates a new form
    const again = await run('Demo request')
    expect(again.value.created).toBe(true)
    expect(again.value.id).not.toBe(id)
  })

  it('drift: a reused captured form renamed between plan and commit is not answered under the old name', async () => {
    const id = await seedCaptured({ name: 'Demo request' })
    e.betweenPlanAndCommit(async () => {
      await e.update('forms', id, { name: 'Renamed' })
    })
    const err = await errorOf(run('Demo request'))
    expect(err).toBeInstanceOf(UnitDriftError)
  })
})
