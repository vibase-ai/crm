import { describe, expect, it } from 'vitest'
import type { CapturedMessage, ConnectorHost } from './index.js'
import { ConnectorHostError, createFakeHost } from './index.js'

// CHN1072 group 7 (1070.9, 1072.8): the kit's fake host for an author's own tests. It refuses what the real host refuses, with the same codes, and records what a connector did.
const msg = (id: string): CapturedMessage => ({
  provider_message_id: id,
  provider_thread_id: `t-${id}`,
  external_id: `<${id}@x.test>`,
  in_reply_to: null,
  thread_hints: [],
  occurred_at: '2026-12-01T09:00:00.000Z',
  subject: null,
  participants: [{ kind: 'email', value: 'a@x.test', role: 'from' }],
  sent_by_connection: false,
  text: 'hi',
  attachments: [],
  original: { bytes: new Uint8Array([1]), ext: 'eml', content_type: 'message/rfc822' },
})
const seeded = () =>
  createFakeHost({
    connections: [
      { id: 'c1', capabilities: ['capture', 'send'], address: 'own@x.test' },
      { id: 'c2', capabilities: ['send'] },
      { id: 'c3', capabilities: ['capture'], status: 'reauth_required' },
    ],
    settings: { api_key: 'k' },
    credentials: { c1: { token: 't' } },
    workflows: ['sync'],
  })
const code = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
  try {
    await (typeof p === 'function' ? p() : p)
  } catch (e) {
    if (e instanceof ConnectorHostError) return e.code
    throw e
  }
  return 'no refusal'
}

describe('the fake host refuses what the real host refuses, with its codes', () => {
  it('a capture on a connection it was not seeded with is connection_not_found', async () => {
    expect(await code(seeded().capture('nope', [msg('a')]))).toBe('connection_not_found')
  })
  it('a capture without the capture capability is capability_missing', async () => {
    expect(await code(seeded().capture('c2', [msg('a')]))).toBe('capability_missing')
  })
  it('a capture on a connection that is not active is connection_not_active', async () => {
    expect(await code(seeded().capture('c3', [msg('a')]))).toBe('connection_not_active')
  })
  it('a capture of more than 25 messages is too_many_messages, 25 is fine', async () => {
    const host = seeded()
    expect(
      await code(
        host.capture(
          'c1',
          Array.from({ length: 26 }, (_, i) => msg(`m${i}`)),
        ),
      ),
    ).toBe('too_many_messages')
    expect(
      await host.capture(
        'c1',
        Array.from({ length: 25 }, (_, i) => msg(`n${i}`)),
      ),
    ).toEqual({ captured: 25, existing: 0, skipped: 0 })
  })
  it('a status outside the three is invalid_status; an unseeded connection is connection_not_found', async () => {
    const host = seeded()
    expect(await code(host.setStatus('c1', 'closed' as never))).toBe('invalid_status')
    expect(await code(host.setStatus('nope', 'active'))).toBe('connection_not_found')
  })
  // CHN1150 group 2 (D3): a reason is a code, refused with the real host's code before anything is recorded.
  it.each([
    ['an empty string', ''],
    ['an uppercase code', 'Zernio_key_rejected'],
    ['a code with a space', 'key rejected'],
    ['a code with a hyphen', 'key-rejected'],
    ['a leading digit', '1key_rejected'],
    ['65 characters', `a${'b'.repeat(64)}`],
    ['a message carrying a key-like string', 'bad key sk_live_0123456789abcdef'],
  ])('CHN1150: %s as a reason is invalid_reason and records no status', async (_n, reason) => {
    const host = seeded()
    expect(await code(host.setStatus('c1', 'reauth_required', reason))).toBe('invalid_reason')
    expect(host.recorded.statuses).toEqual([])
    expect((await host.connections()).find((c) => c.id === 'c1')?.status).toBe('active')
  })
  it('CHN1150: 64 characters and no reason are accepted and recorded; a bad status or reason is refused before the connection is looked up', async () => {
    const host = seeded()
    const long = `z${'a'.repeat(63)}`
    await host.setStatus('c1', 'reauth_required', long)
    await host.setStatus('c2', 'suspended')
    expect(host.recorded.statuses).toEqual([
      { connection_id: 'c1', status: 'reauth_required', reason: long },
      { connection_id: 'c2', status: 'suspended' },
    ])
    expect(await code(host.setStatus('c1', 'closed' as never, 'Bad Reason'))).toBe('invalid_status')
    expect(await code(host.setStatus('nope', 'suspended', 'Bad Reason'))).toBe('invalid_reason')
  })
  it('credentials of an unseeded connection are connection_not_found; storing nothing is invalid_credential', async () => {
    const host = seeded()
    expect(await code(host.credentials('nope'))).toBe('connection_not_found')
    expect(await code(host.storeCredential('c1', null))).toBe('invalid_credential')
  })
  it('an undeclared Workflow name is workflow_unknown', async () => {
    expect(await code(() => seeded().workflow('other'))).toBe('workflow_unknown')
  })
})

describe('CHN1124 group 1: the fake host lists the account of each connection', () => {
  it('lists account_id: the one given, else the connection id', async () => {
    const host = createFakeHost({
      connections: [
        { id: 'c1', account_id: 'acct-1', capabilities: ['capture'] },
        { id: 'c2', capabilities: ['capture'], status: 'suspended' },
      ],
    })
    expect((await host.connections()).map((c) => [c.id, c.account_id, c.status])).toEqual([
      ['c1', 'acct-1', 'active'],
      ['c2', 'c2', 'suspended'],
    ])
  })
})

describe('the fake host answers and records what a connector did', () => {
  it('lists its seeded connections, its settings and a seeded credential', async () => {
    const host = seeded()
    expect((await host.connections()).map((c) => c.id)).toEqual(['c1', 'c2', 'c3'])
    expect(await host.settings()).toEqual({ api_key: 'k' })
    expect(await host.credentials('c1')).toEqual({ token: 't' })
  })
  it('records captures, statuses, stored credentials and Workflow creations; a second capture of one message is existing', async () => {
    const host = seeded()
    await host.capture('c1', [msg('a')])
    expect(await host.capture('c1', [msg('a'), msg('b')])).toEqual({ captured: 1, existing: 1, skipped: 0 })
    await host.setStatus('c1', 'suspended', 'too_many_errors')
    await host.storeCredential('c1', { token: 'new' })
    expect(await host.credentials('c1')).toEqual({ token: 'new' })
    await host.workflow('sync').create({ id: 'run-1', params: { n: 1 } })
    expect(host.recorded.captures.map((c) => [c.connection_id, c.messages.length])).toEqual([
      ['c1', 1],
      ['c1', 2],
    ])
    expect(host.recorded.statuses).toEqual([{ connection_id: 'c1', status: 'suspended', reason: 'too_many_errors' }])
    expect(host.recorded.storedCredentials).toEqual([{ connection_id: 'c1', credential: { token: 'new' } }])
    expect(host.recorded.workflowCreations).toEqual([{ name: 'sync', options: { id: 'run-1', params: { n: 1 } } }])
  })
  it('assigns to ConnectorHost', () => {
    const host: ConnectorHost = seeded()
    expect(host).toBeDefined()
  })
})

// [[CHN1101]] group 4 (D4, D6): captureEvents on the fake host. The refusal codes for the same inputs as core's host are run beside the real one in `@vibase/api`'s `host-events.integration.d1.test.ts`.
describe('captureEvents on the fake host', () => {
  const event = (id: string) => ({
    external_id: id,
    status: 'confirmed' as const,
    start_at: '2026-12-15T10:00:00.000Z',
    end_at: '2026-12-15T10:30:00.000Z',
    attendees: [{ address: 'a@x.test', role: 'organizer' as const, response: 'accepted' as const }],
  })
  it('records each call and counts a new id created, a known one updated, an unknown cancellation skipped', async () => {
    const host = createFakeHost({ connections: [{ id: 'c1', capabilities: ['capture'] }] })
    expect(await host.captureEvents('c1', [event('e1')])).toEqual({
      created: 1,
      updated: 0,
      unchanged: 0,
      skipped: {},
      failed: 0,
    })
    expect(await host.captureEvents('c1', [event('e1')])).toMatchObject({ created: 0, updated: 1 })
    expect(await host.captureEvents('c1', [{ external_id: 'nope', status: 'cancelled', attendees: [] }])).toMatchObject(
      { skipped: { cancelled_unknown: 1 } },
    )
    expect(host.recorded.eventCaptures.map((c) => c.events.length)).toEqual([1, 1, 1])
  })
  it('does not refuse an id of 1,025 characters: it is a bound the mapper skips', async () => {
    const host = createFakeHost({ connections: [{ id: 'c1', capabilities: ['capture'] }] })
    await expect(host.captureEvents('c1', [event('x'.repeat(1025))])).resolves.toMatchObject({ created: 1 })
  })
  it('refuses a date-only instant and an attendee with an extra key as invalid_message', async () => {
    const host = createFakeHost({ connections: [{ id: 'c1', capabilities: ['capture'] }] })
    await expect(code(host.captureEvents('c1', [{ ...event('e1'), start_at: '2026-12-15' }]))).resolves.toBe(
      'invalid_message',
    )
    const odd = {
      ...event('e1'),
      attendees: [{ address: 'a@x.test', role: 'organizer', response: 'accepted', extra: 1 }],
    }
    await expect(code(host.captureEvents('c1', [odd as never]))).resolves.toBe('invalid_message')
  })
  it('refuses channel_missing when the connector it stands for does not carry calendar', async () => {
    const host = createFakeHost({ connections: [{ id: 'c1', capabilities: ['capture'] }], channels: ['email'] })
    await expect(code(host.captureEvents('c1', [event('e1')]))).resolves.toBe('channel_missing')
  })
})

// [[CHN213]] D4: a captured message names its channel; the same case table runs against core's host (`packages/api/src/connectors/dm-capture.integration.d1.test.ts` runs the identical table).
describe('the fake host takes the message channel as core does', () => {
  const dm = (id: string, channel?: string): CapturedMessage =>
    ({ ...msg(id), ...(channel ? { channel } : {}) }) as CapturedMessage
  const table: Array<[string, readonly string[] | undefined, string | undefined, string]> = [
    ['one message channel, none named', ['whatsapp'], undefined, 'ok'],
    ['one message channel plus calendar, none named', ['whatsapp', 'calendar'], undefined, 'ok'],
    ['two message channels, none named', ['email', 'whatsapp'], undefined, 'invalid_message'],
    ['two message channels, one named', ['email', 'whatsapp'], 'whatsapp', 'ok'],
    ['a channel the connector does not carry', ['whatsapp'], 'email', 'invalid_message'],
    ['calendar', ['whatsapp', 'calendar'], 'calendar', 'invalid_message'],
    ['form', ['whatsapp'], 'form', 'invalid_message'],
    ['an unknown channel', ['whatsapp'], 'telegram', 'invalid_message'],
    ['no channels declared: email by default', undefined, undefined, 'ok'],
    ['no channels declared: whatsapp named', undefined, 'whatsapp', 'invalid_message'],
  ]
  it.each(table)('%s', async (_name, channels, named, expected) => {
    const host = createFakeHost({
      connections: [{ id: 'c1', capabilities: ['capture'] }],
      ...(channels ? { channels: channels as never } : {}),
    })
    expect(await code(host.capture('c1', [dm('a', named)]))).toBe(expected === 'ok' ? 'no refusal' : expected)
  })
})

// [[CHN1131]] groups 2 and 3 ([[CHN211]] D10, D11): `known`, `cursor` and `setCursor`. The case table below is the one core's host runs too (`packages/api/src/connectors/host-sync.integration.d1.test.ts`), so the fake refuses what core refuses with the same codes.
describe('CHN1131 group 2: host.known (D10)', () => {
  const two = () =>
    createFakeHost({
      connections: [
        { id: 'a', capabilities: ['capture'] },
        { id: 'b', capabilities: ['capture'] },
      ],
    })
  it('answers only the ids captured on that connection, in the order asked, each once', async () => {
    const host = two()
    await host.capture('a', [msg('m1'), msg('m2')])
    await host.capture('b', [msg('m3')])
    expect(await host.known('a', ['m2', 'm3', 'zz', 'm1', 'm2'])).toEqual(['m2', 'm1'])
    expect(await host.known('b', ['m1', 'm2', 'm3'])).toEqual(['m3'])
  })
  it('empty input and a connection with nothing captured answer []', async () => {
    const host = two()
    expect(await host.known('a', [])).toEqual([])
    expect(await host.known('a', ['m1'])).toEqual([])
  })
  it('100 ids are fine, 101 are too_many_ids; an unknown connection is connection_not_found', async () => {
    const host = two()
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`)
    expect(await host.known('a', ids(100))).toEqual([])
    expect(await code(host.known('a', ids(101)))).toBe('too_many_ids')
    expect(await code(host.known('nope', ['m1']))).toBe('connection_not_found')
    expect(await code(host.known('a', 'm1' as never))).toBe('invalid_message')
  })
})

describe('CHN1131 group 3: host.cursor and host.setCursor (D11)', () => {
  const two = () =>
    createFakeHost({
      connections: [
        { id: 'a', capabilities: ['capture'] },
        { id: 'b', capabilities: ['capture'] },
      ],
    })
  it('round-trips, null clears, and an unknown name reads null', async () => {
    const host = two()
    expect(await host.cursor('a', 'inbox')).toBeNull()
    await host.setCursor('a', 'inbox', 'https://graph.test/delta?token=1')
    expect(await host.cursor('a', 'inbox')).toBe('https://graph.test/delta?token=1')
    await host.setCursor('a', 'inbox', 'next')
    expect(await host.cursor('a', 'inbox')).toBe('next')
    await host.setCursor('a', 'inbox', null)
    expect(await host.cursor('a', 'inbox')).toBeNull()
    expect(await host.cursor('a', 'sent')).toBeNull()
  })
  it('two connections and two names never see each other', async () => {
    const host = two()
    await host.setCursor('a', 'inbox', 'a-inbox')
    await host.setCursor('b', 'inbox', 'b-inbox')
    await host.setCursor('a', 'sent', 'a-sent')
    expect(await host.cursor('a', 'inbox')).toBe('a-inbox')
    expect(await host.cursor('b', 'inbox')).toBe('b-inbox')
    expect(await host.cursor('b', 'sent')).toBeNull()
  })
  const refusals: Array<[string, () => Promise<unknown>, string]> = [
    ['an unknown connection', () => two().cursor('nope', 'inbox'), 'connection_not_found'],
    ['setCursor on an unknown connection', () => two().setCursor('nope', 'inbox', 'x'), 'connection_not_found'],
    ['a name with a capital', () => two().cursor('a', 'Inbox'), 'invalid_cursor'],
    ['a name with a colon', () => two().setCursor('a', 'in:box', 'x'), 'invalid_cursor'],
    ['an empty name', () => two().cursor('a', ''), 'invalid_cursor'],
    ['a name of 41 characters', () => two().cursor('a', `a${'b'.repeat(40)}`), 'invalid_cursor'],
    ['an empty value', () => two().setCursor('a', 'inbox', ''), 'invalid_cursor'],
    ['a value over 8,192 characters', () => two().setCursor('a', 'inbox', 'x'.repeat(8193)), 'invalid_cursor'],
    ['a value that is not a string', () => two().setCursor('a', 'inbox', 5 as never), 'invalid_cursor'],
  ]
  it.each(refusals)('refuses %s by name', async (_label, call, expected) => {
    expect(await code(call())).toBe(expected)
  })
  it('a value of 8,192 characters and a name of 40 are accepted', async () => {
    const host = two()
    await host.setCursor('a', `a${'b'.repeat(39)}`, 'x'.repeat(8192))
    expect((await host.cursor('a', `a${'b'.repeat(39)}`))?.length).toBe(8192)
  })
  it('writes no capture, status or credential record', async () => {
    const host = two()
    await host.setCursor('a', 'inbox', 'x')
    expect(host.recorded).toMatchObject({ captures: [], statuses: [], storedCredentials: [] })
  })
})

// CHN1152 group 2 (D3): `recordSync` refuses what core's host refuses, with its codes, and records what the connector reported.
describe('CHN1152: the fake host’s recordSync', () => {
  it.each([
    ['an empty string', ''],
    ['an uppercase code', 'Zernio_unreachable'],
    ['a message with spaces', 'could not reach zernio'],
    ['65 characters', `a${'b'.repeat(64)}`],
  ])('%s as a code is invalid_reason and records nothing', async (_n, c) => {
    const host = seeded()
    expect(await code(host.recordSync('c1', { ok: false, code: c }))).toBe('invalid_reason')
    expect(host.recorded.syncs).toEqual([])
  })
  it('an outcome of neither shape is invalid_reason; a bad code is refused before the connection is looked up; an unknown connection is connection_not_found', async () => {
    const host = seeded()
    for (const bad of [undefined, null, {}, { ok: 'yes' }, { ok: false }, 'ok'] as never[])
      expect(await code(host.recordSync('c1', bad))).toBe('invalid_reason')
    expect(await code(host.recordSync('nope', { ok: false, code: 'Bad' }))).toBe('invalid_reason')
    expect(await code(host.recordSync('nope', { ok: true }))).toBe('connection_not_found')
    expect(host.recorded.syncs).toEqual([])
  })
  it('records each outcome in order, a 64-character code included', async () => {
    const host = seeded()
    const long = `z${'a'.repeat(63)}`
    await host.recordSync('c1', { ok: true })
    await host.recordSync('c1', { ok: false, code: long })
    expect(host.recorded.syncs).toEqual([
      { connection_id: 'c1', outcome: { ok: true } },
      { connection_id: 'c1', outcome: { ok: false, code: long } },
    ])
  })
  it('the fake reads the one exported pattern: no second copy of its parts in the kit’s sources', async () => {
    const { readFileSync } = await import('node:fs')
    const fake = readFileSync(new URL('./fake-host.ts', import.meta.url), 'utf8')
    expect(fake).toContain('STATUS_REASON_PATTERN')
    expect(fake).not.toContain('a-z0-9_')
  })
})
