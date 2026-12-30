import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider, type SendInput, type SendOutcome } from '@vibase/connector'
import { DM_ID, dmCalls, dmConnector, resetDm } from '../test/dm-connector.js'
import { openConnectorKit, type ConnectorKit } from '../test/connector-kit.js'
import type { Actor, Res } from '../test/action-kit.js'

// [[CHN1124]] groups 4 to 8 (D9, D10, D11, decisions 2 to 5): `messages.send` replies on a WhatsApp thread through a connector, with the DM refusals, the counterpart and do-not-contact checks, the pinned counterpart,
// the approval path, and email sends unchanged. On a local D1 binding; the DM thread is captured through the host by the fixture DM connector, never inserted.
let k: ConnectorKit
let writer: Actor
let proposer: Actor
const OWN = '+14155550100'
const THEM = '+14155550199'
const OTHER = '+14155550188'
const MAIL_OWN = 'own@mailer.test'
const SEND = '/api/v1/messages/send'
const AR = '/api/v1/action-requests'
const dm = dmConnector()
const mailSend = vi.fn<(input: SendInput) => Promise<SendOutcome>>()
const mailer = defineConnector({
  id: 'mailer',
  provider: defineProvider({ id: 'mailerp' }),
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
  send: ((input: SendInput) => mailSend(input)) as never,
})
const connectors = [dm, mailer]

beforeAll(async () => {
  k = await openConnectorKit({ connectors })
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  await k.d1.prepare("delete from connection_providers where provider <> 'google'").run()
  k.setNow(new Date('2026-12-01T10:00:00.000Z'))
  resetDm()
  mailSend.mockReset()
  mailSend.mockResolvedValue({ kind: 'sent', result: { provider_message_id: 'm-out' } })
  writer = await k.actor('writer', 'agent', [
    'messages:write',
    'messages:read',
    'action_requests:read',
    'interactions:read',
  ])
  proposer = await k.actor('proposer', 'agent', ['messages:request_approval', 'messages:read', 'action_requests:read'])
})

const bytes = (text: string) => new TextEncoder().encode(text)
/** A captured WhatsApp message of `from` to `to`; messages of one conversation share `conv`. */
const dmMessage = (id: string, over: Record<string, unknown> = {}, from = THEM, to = OWN, conv = 'conv-1') => ({
  provider_message_id: id,
  provider_thread_id: conv,
  external_id: `wamid.${id}`,
  in_reply_to: null,
  thread_hints: [],
  occurred_at: '2026-12-01T09:00:00.000Z',
  subject: null,
  participants: [
    { kind: 'phone', value: from, name: 'Dana', role: 'from' },
    { kind: 'phone', value: to, role: 'to' },
  ],
  sent_by_connection: from === OWN,
  text: `Hello ${id}`,
  attachments: [],
  original: { bytes: bytes(`{"id":"${id}"}`), ext: 'json', content_type: 'application/json' },
  ...over,
})
const capture = (connection: string, ...messages: Array<Record<string, unknown>>) =>
  k.hostFor(dm).capture(connection, messages)
/** A DM connection with one inbound message captured: its connection and thread. */
async function dmThread(address = OWN) {
  const connection = await k.connect(dm, address)
  await capture(connection, dmMessage('m1'))
  const thread = (await k.rows('threads'))[0]!.id as string
  return { connection, thread }
}

let keys = 0
const reply = (connection: string, thread: string, over: Record<string, unknown> = {}, actor = writer): Promise<Res> =>
  k.call(actor, 'POST', SEND, {
    connection_id: connection,
    mode: 'reply',
    thread_id: thread,
    body: 'the answer',
    idempotency_key: `k${keys++}`,
    ...over,
  })
const proposeReply = (connection: string, thread: string, over: Record<string, unknown> = {}) =>
  k.call(proposer, 'POST', AR, {
    operation: 'messages.send',
    arguments: { connection_id: connection, mode: 'reply', thread_id: thread, body: 'proposed', ...over },
    reason: 'review',
  })
const approve = (id: string) => k.call(writer, 'POST', `${AR}/${id}/approve`, {})
const execution = async (id: string) => (await k.rows('action_executions', 'id = ?', id))[0]!
const code = (out: Res) => [out.status, out.body?.error?.code]
const noExecution = async () => expect(await k.rows('action_executions')).toEqual([])

describe('group 4: email sends are unchanged (D9, D11)', () => {
  const emailThread = async () => {
    const connection = await k.connect(mailer, MAIL_OWN)
    const sent = await k.hostFor(mailer).capture(connection, [
      {
        provider_message_id: 'e1',
        provider_thread_id: 'mail-thread-1',
        external_id: '<e1@x.test>',
        in_reply_to: null,
        thread_hints: [],
        occurred_at: '2026-12-01T09:00:00.000Z',
        subject: 'Question',
        participants: [
          { kind: 'email', value: 'ann@example.test', role: 'from' },
          { kind: 'email', value: MAIL_OWN, role: 'to' },
        ],
        sent_by_connection: false,
        text: 'a question',
        attachments: [],
        original: { bytes: bytes('x'), ext: 'eml', content_type: 'message/rfc822' },
      } as never,
    ])
    expect(sent.captured).toBe(1)
    return { connection, thread: (await k.rows('threads', "channel = 'email'"))[0]!.id as string }
  }
  it('an email reply with zero recipients is 400 validation_error with today’s message', async () => {
    const { connection, thread } = await emailThread()
    const out = await reply(connection, thread)
    expect(code(out)).toEqual([400, 'validation_error'])
    expect(out.body.error.message).toBe('one to fifty recipients required')
    await noExecution()
  })
  it('an email reply with more than fifty recipients is 400 validation_error with today’s message', async () => {
    const { connection, thread } = await emailThread()
    const to = Array.from({ length: 50 }, (_, i) => `r${i}@example.test`)
    const out = await reply(connection, thread, { to, cc: ['one-more@example.test'] })
    expect(code(out)).toEqual([400, 'validation_error'])
    expect(out.body.error.message).toBe('one to fifty recipients required')
    await noExecution()
  })
  it('a new send with zero recipients is refused by the schema, as today', async () => {
    const connection = await k.connect(mailer, MAIL_OWN)
    const out = await k.call(writer, 'POST', SEND, {
      connection_id: connection,
      mode: 'new',
      subject: 'Hi',
      body: 'x',
      idempotency_key: 'z0',
    })
    expect(code(out)).toEqual([400, 'validation_error'])
    expect(out.body.error.message).toBe('one to fifty recipients required')
  })
  it('an email reply with a recipient is sent, and the connector gets channel email and the same post as before', async () => {
    const { connection, thread } = await emailThread()
    const out = await reply(connection, thread, { to: ['ann@example.test'] })
    expect(out.status).toBe(202)
    await k.runDue()
    expect(mailSend).toHaveBeenCalledTimes(1)
    const row = await execution(out.body.id)
    expect(mailSend.mock.calls[0]![0]).toEqual({
      connection_id: connection,
      channel: 'email',
      client_ref: row.client_ref,
      post: {
        from: MAIL_OWN,
        to: ['ann@example.test'],
        cc: [],
        bcc: [],
        subject: 'Re: Question',
        text: 'the answer',
        client_ref: row.client_ref,
        provider_thread_id: 'mail-thread-1',
        provider_anchor_id: 'e1',
        anchor_external_id: '<e1@x.test>',
        in_reply_to: '<e1@x.test>',
        references: ['<e1@x.test>'],
      },
    })
  })
  it('a new email send reaches the connector with channel email', async () => {
    const connection = await k.connect(mailer, MAIL_OWN)
    const out = await k.call(writer, 'POST', SEND, {
      connection_id: connection,
      mode: 'new',
      subject: 'Hello',
      to: ['r@example.test'],
      body: 'b',
      idempotency_key: 'n1',
    })
    expect(out.status).toBe(202)
    await k.runDue()
    expect(mailSend.mock.calls[0]![0]).toMatchObject({ channel: 'email', post: { subject: 'Hello' } })
  })
})

describe('group 5: a DM reply, sent directly (D9, D11)', () => {
  it('reaches the connector send once with the channel, the counterpart and the anchor, and a client_ref at vibase.invalid', async () => {
    const { connection, thread } = await dmThread()
    const out = await reply(connection, thread)
    expect(out.status).toBe(202)
    await k.runDue()
    await k.runDue()
    expect(dmCalls.sent).toHaveLength(1)
    const row = await execution(out.body.id)
    expect(row.status).toBe('done')
    expect(row.client_ref).toMatch(/@vibase\.invalid$/)
    const input = dmCalls.sent[0]!
    expect(input).toEqual({
      connection_id: connection,
      channel: 'whatsapp',
      client_ref: row.client_ref,
      post: {
        from: OWN,
        to: [THEM],
        cc: [],
        bcc: [],
        subject: '',
        text: 'the answer',
        client_ref: row.client_ref,
        provider_thread_id: 'conv-1',
        provider_anchor_id: 'm1',
        anchor_external_id: 'wamid.m1',
      },
    })
    expect(Object.keys(input.post)).not.toContain('in_reply_to')
    expect(Object.keys(input.post)).not.toContain('references')
  })
  it('a reply after the owner’s own message on the thread still names the counterpart, and the latest message is the anchor', async () => {
    const { connection, thread } = await dmThread()
    await capture(connection, dmMessage('m2', { occurred_at: '2026-12-01T09:30:00.000Z' }, OWN, THEM))
    const out = await reply(connection, thread)
    expect(out.status).toBe(202)
    await k.runDue()
    expect(dmCalls.sent[0]!.post).toMatchObject({
      to: [THEM],
      provider_anchor_id: 'm2',
      anchor_external_id: 'wamid.m2',
    })
  })
})

describe('group 6: DM refusals (matrix)', () => {
  const recipient = 'someone@example.test'
  it.each(['to', 'cc', 'bcc'])('%s alone is 422 recipients_not_allowed', async (field) => {
    const { connection, thread } = await dmThread()
    const out = await reply(connection, thread, { [field]: [recipient] })
    expect(code(out)).toEqual([422, 'recipients_not_allowed'])
    expect(out.body.error.message).toBe('a WhatsApp reply goes to the conversation; send no recipients')
    await noExecution()
  })
  it('new on the DM connection is 422 template_required', async () => {
    const connection = await k.connect(dm, OWN)
    const out = await k.call(writer, 'POST', SEND, {
      connection_id: connection,
      mode: 'new',
      subject: 'Hi',
      to: [recipient],
      body: 'x',
      idempotency_key: 'tpl',
    })
    expect(code(out)).toEqual([422, 'template_required'])
    expect(out.body.error.message).toBe(
      'starting a WhatsApp conversation, or replying after 24 hours, needs an approved template, which Vibase does not send yet',
    )
    await noExecution()
  })
  it('new on a connection that is not usable is refused as a connection first', async () => {
    const connection = await k.connect(dm, OWN, ['capture'])
    const out = await k.call(writer, 'POST', SEND, {
      connection_id: connection,
      mode: 'new',
      subject: 'Hi',
      to: [recipient],
      body: 'x',
      idempotency_key: 'tpl2',
    })
    expect(code(out)).toEqual([409, 'connection_cannot_send'])
  })
  it('a DM connection without send is 409 connection_cannot_send', async () => {
    const { connection, thread } = await dmThread()
    await k.d1.prepare('update connections set capabilities = \'["capture"]\' where id = ?').bind(connection).run()
    expect(code(await reply(connection, thread))).toEqual([409, 'connection_cannot_send'])
    await noExecution()
  })
  it('the connector uninstalled is 409 connection_cannot_send', async () => {
    const { connection, thread } = await dmThread()
    const at = k.connectors.indexOf(dm)
    k.connectors.splice(at, 1)
    try {
      expect(code(await reply(connection, thread))).toEqual([409, 'connection_cannot_send'])
    } finally {
      k.connectors.splice(at, 0, dm)
    }
  })
  it('a connector that no longer carries the thread’s channel is 409 connection_cannot_send', async () => {
    const { connection, thread } = await dmThread()
    const at = k.connectors.indexOf(dm)
    k.connectors.splice(at, 1, { ...dm, channels: ['email'] } as never)
    try {
      expect(code(await reply(connection, thread))).toEqual([409, 'connection_cannot_send'])
    } finally {
      k.connectors.splice(at, 1, dm)
    }
  })
  it('an email connector’s connection replying on the WhatsApp thread is 409 no_sendable_connection', async () => {
    const { thread } = await dmThread()
    const mail = await k.connect(mailer, MAIL_OWN)
    expect(code(await reply(mail, thread, { to: ['a@example.test'] }))).toEqual([409, 'no_sendable_connection'])
    expect(code(await reply(mail, thread))).toEqual([409, 'no_sendable_connection'])
  })
  it('a thread with no live counterpart is 409 no_counterpart', async () => {
    const { connection, thread } = await dmThread()
    await k.d1.prepare('update identities set deleted_at = ? where value = ?').bind(k.now().toISOString(), THEM).run()
    const out = await reply(connection, thread)
    expect(code(out)).toEqual([409, 'no_counterpart'])
    expect(out.body.error.message).toBe('the thread has no single other participant to reply to')
  })
  it('a thread with two counterparts is 409 no_counterpart', async () => {
    const { connection, thread } = await dmThread()
    await capture(connection, dmMessage('m2', {}, OTHER, OWN))
    expect((await k.rows('threads')).length).toBe(1)
    expect(code(await reply(connection, thread))).toEqual([409, 'no_counterpart'])
    await noExecution()
  })

  describe('the refusal order (decision 3): connection, anchor, recipients, counterpart, do-not-contact', () => {
    it('recipients and no counterpart: the recipients rule answers', async () => {
      const { connection, thread } = await dmThread()
      await k.d1.prepare('update identities set deleted_at = ? where value = ?').bind(k.now().toISOString(), THEM).run()
      expect(code(await reply(connection, thread, { to: [recipient] }))).toEqual([422, 'recipients_not_allowed'])
    })
    it('no counterpart and a flagged contact among two: the counterpart rule answers before do-not-contact', async () => {
      const { connection, thread } = await dmThread()
      await capture(connection, dmMessage('m2', {}, OTHER, OWN))
      await flaggedContact(THEM)
      expect(code(await reply(connection, thread))).toEqual([409, 'no_counterpart'])
    })
    it('a connection that cannot send and recipients: the connection answers', async () => {
      const { connection, thread } = await dmThread()
      await k.d1.prepare('update connections set capabilities = \'["capture"]\' where id = ?').bind(connection).run()
      expect(code(await reply(connection, thread, { to: [recipient] }))).toEqual([409, 'connection_cannot_send'])
    })
    it('no anchor on the connection and recipients: the anchor answers', async () => {
      const { thread } = await dmThread()
      const second = await k.connect(dm, '+14155550111')
      expect(code(await reply(second, thread, { to: [recipient] }))).toEqual([409, 'no_sendable_connection'])
    })
    it('recipients and a flagged counterpart: the recipients rule answers', async () => {
      const { connection, thread } = await dmThread()
      await flaggedContact(THEM)
      expect(code(await reply(connection, thread, { to: [recipient] }))).toEqual([422, 'recipients_not_allowed'])
    })
  })
})

/** A contact with do_not_contact (or not) holding the phone identity of `number`, which capture left unattached. */
async function flaggedContact(number: string, flagged = true): Promise<{ contact: string; identity: string }> {
  const made = await k.call(k.owner, 'POST', '/api/v1/contacts', { name: 'Dana', do_not_contact: flagged })
  expect(made.status).toBe(201)
  const identity = (await k.rows('identities', 'value = ?', number))[0]!.id as string
  const out = await k.call(k.owner, 'PATCH', `/api/v1/identities/${identity}`, { contact_id: made.body.id })
  expect(out.status).toBe(200)
  return { contact: made.body.id, identity }
}

describe('group 7: do-not-contact on the counterpart, and the pinned counterpart (D9)', () => {
  it('outreach to a flagged counterpart is 409 recipient_do_not_contact naming the number', async () => {
    const { connection, thread } = await dmThread()
    await flaggedContact(THEM)
    const out = await reply(connection, thread)
    expect(code(out)).toEqual([409, 'recipient_do_not_contact'])
    expect(out.body.error.message).toBe(
      `do not contact: ${THEM}. A message that is not outreach takes category: service`,
    )
    expect(JSON.stringify(out.body)).not.toContain('Dana')
    await noExecution()
  })
  it('service to a flagged counterpart is sent', async () => {
    const { connection, thread } = await dmThread()
    await flaggedContact(THEM)
    const out = await reply(connection, thread, { category: 'service' })
    expect(out.status).toBe(202)
    await k.runDue()
    expect(dmCalls.sent).toHaveLength(1)
  })
  it('outreach to an unflagged counterpart is sent', async () => {
    const { connection, thread } = await dmThread()
    await flaggedContact(THEM, false)
    expect((await reply(connection, thread)).status).toBe(202)
  })
  it('a counterpart with no contact is sent (empty state)', async () => {
    const { connection, thread } = await dmThread()
    expect((await k.rows('identities', 'value = ?', THEM))[0]!.contact_id).toBeNull()
    expect((await reply(connection, thread)).status).toBe(202)
  })

  describe('drift between authorise and commit aborts the unit', () => {
    /** Runs `effect` after the second plan read of the next call (authorise), before its commit. */
    const afterAuthorise = (effect: () => Promise<void>) =>
      k.beforeCommit(async () => {
        k.beforeCommit(effect)
      })
    it('the flag is set on the counterpart’s contact', async () => {
      const { connection, thread } = await dmThread()
      const { contact } = await flaggedContact(THEM, false)
      afterAuthorise(async () => {
        const out = await k.call(k.owner, 'PATCH', `/api/v1/contacts/${contact}`, { do_not_contact: true })
        expect(out.status).toBe(200)
      })
      const out = await reply(connection, thread)
      expect(code(out)).toEqual([409, 'recipient_do_not_contact'])
      expect(out.body.error.message).toContain(THEM)
      await noExecution()
    })
    it('the counterpart identity is moved to a flagged contact', async () => {
      const { connection, thread } = await dmThread()
      const { identity } = await flaggedContact(THEM, false)
      const to = await k.call(k.owner, 'POST', '/api/v1/contacts', { name: 'Flagged', do_not_contact: true })
      afterAuthorise(async () => {
        const out = await k.call(k.owner, 'PATCH', `/api/v1/identities/${identity}`, { contact_id: to.body.id })
        expect(out.status).toBe(200)
      })
      const out = await reply(connection, thread)
      expect(code(out)).toEqual([409, 'recipient_do_not_contact'])
      await noExecution()
    })
    it('the counterpart is replaced by another participant: the unit is planned afresh and goes to the new one, never the stale number', async () => {
      const { connection, thread } = await dmThread()
      const identity = (await k.rows('identities', 'value = ?', THEM))[0]!.id as string
      afterAuthorise(async () => {
        await k.d1
          .prepare('update identities set deleted_at = ? where id = ?')
          .bind(k.now().toISOString(), identity)
          .run()
        await capture(connection, dmMessage('m0', { occurred_at: '2026-12-01T08:00:00.000Z' }, OTHER, OWN))
      })
      const out = await reply(connection, thread)
      expect(out.status).toBe(202)
      expect((await execution(out.body.id)).resolution).toMatchObject({ counterpart: OTHER })
      await k.runDue()
      expect(dmCalls.sent[0]!.post.to).toEqual([OTHER])
    })
    it('the counterpart identity is deleted', async () => {
      const { connection, thread } = await dmThread()
      const identity = (await k.rows('identities', 'value = ?', THEM))[0]!.id as string
      afterAuthorise(async () => {
        await k.d1
          .prepare('update identities set deleted_at = ? where id = ?')
          .bind(k.now().toISOString(), identity)
          .run()
      })
      const out = await reply(connection, thread)
      expect(code(out)).toEqual([409, 'no_counterpart'])
      await noExecution()
    })
    it('a second counterpart appears on the thread', async () => {
      const { connection, thread } = await dmThread()
      // Older than the anchor, so the anchor guard stays out of it: this case is the counterpart guard's alone.
      afterAuthorise(async () => {
        await capture(connection, dmMessage('m0', { occurred_at: '2026-12-01T08:00:00.000Z' }, OTHER, OWN))
      })
      const out = await reply(connection, thread)
      expect(code(out)).toEqual([409, 'no_counterpart'])
      await noExecution()
    })
    it('nothing changed: the same call commits', async () => {
      const { connection, thread } = await dmThread()
      let ran = false
      afterAuthorise(async () => {
        ran = true
      })
      expect((await reply(connection, thread)).status).toBe(202)
      expect(ran).toBe(true)
    })
  })
})

describe('group 8: the approval path (invariant 9, decision 4)', () => {
  it('a DM reply proposed with no recipients is created, then approved and sent', async () => {
    const { connection, thread } = await dmThread()
    const p = await proposeReply(connection, thread)
    expect(p.status).toBe(201)
    const approved = await approve(p.body.id)
    expect(approved.status).toBe(200)
    await k.runDue()
    expect(dmCalls.sent).toHaveLength(1)
    expect(dmCalls.sent[0]!).toMatchObject({ channel: 'whatsapp', post: { to: [THEM], text: 'proposed' } })
  })
  it('a newer inbound message captured between proposal and approval becomes the anchor', async () => {
    const { connection, thread } = await dmThread()
    const p = await proposeReply(connection, thread)
    expect(p.status).toBe(201)
    await capture(connection, dmMessage('m2', { occurred_at: '2026-12-01T09:45:00.000Z' }))
    expect((await approve(p.body.id)).status).toBe(200)
    await k.runDue()
    expect(dmCalls.sent[0]!.post).toMatchObject({ provider_anchor_id: 'm2', anchor_external_id: 'wamid.m2' })
  })
  it('a DM reply proposed with recipients is created, then refused at approval with 422 recipients_not_allowed', async () => {
    const { connection, thread } = await dmThread()
    const p = await proposeReply(connection, thread, { to: ['someone@example.test'] })
    expect(p.status).toBe(201)
    const out = await approve(p.body.id)
    expect(code(out)).toEqual([422, 'recipients_not_allowed'])
    await noExecution()
    expect(dmCalls.sent).toEqual([])
  })
  it('an email reply proposed with no recipients is created, then refused at approval with 400 validation_error', async () => {
    const connection = await k.connect(mailer, MAIL_OWN)
    await k.hostFor(mailer).capture(connection, [
      {
        provider_message_id: 'e1',
        provider_thread_id: 'mail-thread-1',
        external_id: '<e1@x.test>',
        in_reply_to: null,
        thread_hints: [],
        occurred_at: '2026-12-01T09:00:00.000Z',
        subject: 'Question',
        participants: [
          { kind: 'email', value: 'ann@example.test', role: 'from' },
          { kind: 'email', value: MAIL_OWN, role: 'to' },
        ],
        sent_by_connection: false,
        text: 'a question',
        attachments: [],
        original: { bytes: bytes('x'), ext: 'eml', content_type: 'message/rfc822' },
      } as never,
    ])
    const thread = (await k.rows('threads', "channel = 'email'"))[0]!.id as string
    const p = await proposeReply(connection, thread)
    expect(p.status).toBe(201)
    const out = await approve(p.body.id)
    expect(code(out)).toEqual([400, 'validation_error'])
    expect(out.body.error.message).toBe('one to fifty recipients required')
    await noExecution()
  })
})

void DM_ID

// [[CHN1151]] D3, D4, D7: a phone in `to` answers by the channel of the send.
describe('CHN1151: a phone in `to`', () => {
  const PHONE = '+14155550177'
  const EMAIL_REFUSAL = 'Invalid email address'
  const mailThread = async () => {
    const connection = await k.connect(mailer, MAIL_OWN)
    await k.hostFor(mailer).capture(connection, [
      {
        provider_message_id: 'e1',
        provider_thread_id: 'mail-thread-1',
        external_id: '<e1@x.test>',
        in_reply_to: null,
        thread_hints: [],
        occurred_at: '2026-12-01T09:00:00.000Z',
        subject: 'Question',
        participants: [
          { kind: 'email', value: 'ann@example.test', role: 'from' },
          { kind: 'email', value: MAIL_OWN, role: 'to' },
        ],
        sent_by_connection: false,
        text: 'a question',
        attachments: [],
        original: { bytes: bytes('x'), ext: 'eml', content_type: 'message/rfc822' },
      } as never,
    ])
    return { connection, thread: (await k.rows('threads', "channel = 'email'"))[0]!.id as string }
  }
  const newMail = (connection: string, to: string[]) =>
    k.call(writer, 'POST', SEND, {
      connection_id: connection,
      mode: 'new',
      subject: 'Hi',
      to,
      body: 'x',
      idempotency_key: `n${keys++}`,
    })
  it('an email connector new send is 400 Invalid email address, nothing queued or sent', async () => {
    const connection = await k.connect(mailer, MAIL_OWN)
    const events = (await k.events()).length
    const out = await newMail(connection, [PHONE])
    expect([...code(out), out.body.error.message]).toEqual([400, 'validation_error', EMAIL_REFUSAL])
    await noExecution()
    expect((await k.events()).length).toBe(events)
    expect(mailSend).not.toHaveBeenCalled()
  })
  it('an email connector reply is 400 Invalid email address, nothing queued or sent', async () => {
    const { connection, thread } = await mailThread()
    const events = (await k.events()).length
    const out = await reply(connection, thread, { to: [PHONE] })
    expect([...code(out), out.body.error.message]).toEqual([400, 'validation_error', EMAIL_REFUSAL])
    await noExecution()
    expect((await k.events()).length).toBe(events)
    expect(mailSend).not.toHaveBeenCalled()
  })
  it.each([THEM, OTHER])('a WhatsApp reply with %s in to is 422 recipients_not_allowed', async (number) => {
    const { connection, thread } = await dmThread()
    const out = await reply(connection, thread, { to: [number] })
    expect(code(out)).toEqual([422, 'recipients_not_allowed'])
    expect(out.body.error.message).toBe('a WhatsApp reply goes to the conversation; send no recipients')
    await noExecution()
    expect(dmCalls.sent).toEqual([])
  })
  it('new on the DM connection with a phone and a subject is 422 template_required', async () => {
    const connection = await k.connect(dm, OWN)
    expect(code(await newMail(connection, [PHONE]))).toEqual([422, 'template_required'])
    await noExecution()
  })
  it('new on the DM connection with a phone and no subject is 400', async () => {
    const connection = await k.connect(dm, OWN)
    const out = await k.call(writer, 'POST', SEND, {
      connection_id: connection,
      mode: 'new',
      to: [PHONE],
      body: 'x',
      idempotency_key: 'nosubject',
    })
    expect(code(out)).toEqual([400, 'validation_error'])
    expect(out.body.error.message).toContain(
      'reply requires thread_id and forbids subject; new requires subject and forbids thread_id',
    )
    await noExecution()
  })
  it('a proposal with a phone on a WhatsApp reply is created, then refused at approval with 422', async () => {
    const { connection, thread } = await dmThread()
    const p = await proposeReply(connection, thread, { to: [THEM] })
    expect(p.status).toBe(201)
    expect(code(await approve(p.body.id))).toEqual([422, 'recipients_not_allowed'])
    await noExecution()
    expect(dmCalls.sent).toEqual([])
  })
})
