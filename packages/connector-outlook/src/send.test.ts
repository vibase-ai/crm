import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OutboundPost, ReconcileOutcome, SendInput, SendOutcome } from '@vibase/connector'
import { ANN, MINUTE, message, rig, type Rig } from './rig.js'
import { CLIENT_REF_PROPERTY, reconcile, send } from './send.js'

// [[CHN1133]] groups 1 to 3 ([[CHN211]] D21, D22): the draft send and its reconcile against the fake Graph, written from Microsoft's documented `createReply`, `message`, `PATCH`, `send` and extended-property shapes (the URLs are in `fixtures.ts`).
// A property the real message type lacks (a `client_ref` field of its own) is a 400 in the fake, and `send` moves a message with a mutable id to a new id, so a send that forgets `Prefer: IdType="ImmutableId"` fails here as it would there.
const REF = '0190b2c4-0000-7000-8000-000000000001@vibase.invalid'
const BODY = 'the authorised body PRIVATE_TEXT'
const post = (o: Partial<OutboundPost> = {}): OutboundPost => ({
  from: 'ann@contoso.com',
  to: ['carol@example.test'],
  cc: [],
  bcc: [],
  subject: 'Hello Carol',
  text: BODY,
  client_ref: REF,
  provider_thread_id: null,
  provider_anchor_id: null,
  ...o,
})
const input = (o: Partial<OutboundPost> = {}): SendInput => ({
  connection_id: 'c1',
  channel: 'email',
  post: post(o),
  client_ref: REF,
})
const NOW = Date.parse('2026-12-22T10:00:20Z')
const go = (r: Rig, o: Partial<OutboundPost> = {}) => send(input(o), r.host, { graph: r.graph, now: () => NOW })
const recon = (r: Rig, o: Partial<OutboundPost> = {}) => reconcile(input(o), r.host, { graph: r.graph, now: () => NOW })
const drafts = (r: Rig) => r.mailbox.all(ANN.id).filter((x) => x.folder === 'drafts')
const calls = (r: Rig) =>
  r.ms.graphCalls.filter((c) => c.path.startsWith('/me/messages')).map((c) => `${c.method} ${c.path.split('?')[0]}`)
const noLeak = (r: Rig, outcome: unknown) => {
  const text = JSON.stringify(outcome)
  for (const secret of [
    BODY,
    'carol@example.test',
    'ann@contoso.com',
    ...r.ms.issuedAccessTokens(),
    r.credential?.refresh_token ?? '',
  ])
    expect(text).not.toContain(secret)
}
let logs: string[]
beforeEach(() => {
  logs = []
  vi.spyOn(console, 'error').mockImplementation((...a) => void logs.push(a.join(' ')))
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')))
})
afterEach(() => vi.restoreAllMocks())

describe('CHN1133 group 1: the send sequence (D21)', () => {
  it('new mail is create, one patch, send, in that order, each with immutable ids, and `sent` carries the immutable id of the message that lands in Sent Items', async () => {
    const r = rig()
    const out = await go(r, { cc: ['dan@example.test'], bcc: ['eve@example.test'] })
    expect(out).toMatchObject({ kind: 'sent', result: { provider_message_id: expect.stringMatching(/^AAMkImm-/) } })
    const id = (out as Extract<SendOutcome, { kind: 'sent' }>).result.provider_message_id as string
    expect(calls(r)).toEqual(['POST /me/messages', `PATCH /me/messages/${id}`, `POST /me/messages/${id}/send`])
    expect(r.ms.graphCalls.filter((c) => c.path.startsWith('/me/messages')).map((c) => c.prefer)).toEqual([
      'IdType="ImmutableId"',
      'IdType="ImmutableId"',
      'IdType="ImmutableId"',
    ])
    // the id the rail is given is the sent copy's: it is in Sent Items, no longer a draft, with the authorised content
    const sent = r.mailbox.find(ANN.id, id)
    expect(sent?.folder).toBe('sentitems')
    expect(sent?.message).toMatchObject({
      isDraft: false,
      subject: 'Hello Carol',
      body: { contentType: 'text', content: BODY },
      to: [{ address: 'carol@example.test' }],
      cc: [{ address: 'dan@example.test' }],
      bcc: [{ address: 'eve@example.test' }],
      props: { [CLIENT_REF_PROPERTY]: REF },
    })
    expect(drafts(r)).toEqual([])
  })

  // [[CHN1163]] D30: every send leaves from the authorised mailbox.
  it('the patch carries from as a recipient equal to post.from, for new mail and for a reply', async () => {
    const r = rig()
    const out = await go(r, { from: 'ann@contoso.com' })
    const id = (out as Extract<SendOutcome, { kind: 'sent' }>).result.provider_message_id as string
    expect(r.mailbox.find(ANN.id, id)?.message.from).toEqual({ address: 'ann@contoso.com' })
    const r2 = rig()
    const anchor = message({ id: 'A1', from: { name: 'Bob', address: 'bob@example.test' } })
    r2.mailbox.add(ANN.id, 'inbox', anchor)
    const out2 = await go(r2, {
      from: 'alias@outlook.com',
      provider_anchor_id: 'A1',
      provider_thread_id: anchor.conversationId,
    })
    const id2 = (out2 as Extract<SendOutcome, { kind: 'sent' }>).result.provider_message_id as string
    expect(r2.mailbox.find(ANN.id, id2)?.message.from).toEqual({ address: 'alias@outlook.com' })
  })

  it('the fake refuses a from that is not the shape of a recipient, as the message type does', async () => {
    const r = rig()
    const made = await r.graph.request(r.host, 'c1', '/me/messages', {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    })
    const { id } = (await made.json()) as { id: string }
    for (const from of ['ann@contoso.com', { address: 'ann@contoso.com' }, {}]) {
      const res = await r.graph.request(r.host, 'c1', `/me/messages/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ from }),
        headers: { 'content-type': 'application/json' },
      })
      expect(res.status, JSON.stringify(from)).toBe(400)
    }
    const ok = await r.graph.request(r.host, 'c1', `/me/messages/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ from: { emailAddress: { address: 'ann@contoso.com' } } }),
      headers: { 'content-type': 'application/json' },
    })
    expect(ok.status).toBe(200)
  })

  it('names the property in the documented `String {guid} Name <name>` form', () => {
    expect(CLIENT_REF_PROPERTY).toMatch(/^String \{[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\} Name [A-Za-z_]+$/)
    expect(CLIENT_REF_PROPERTY).not.toContain('00000000-0000')
  })

  it('a reply is createReply on the anchor, then a patch whose recipients are exactly the post’s: createReply’s default recipient is gone and a bcc is added', async () => {
    const r = rig()
    const anchor = message({ id: 'A1', from: { name: 'Bob', address: 'bob@example.test' } })
    r.mailbox.add(ANN.id, 'inbox', anchor)
    const out = await go(r, {
      provider_anchor_id: 'A1',
      provider_thread_id: anchor.conversationId,
      to: ['carol@example.test'],
      cc: ['dan@example.test'],
      bcc: ['eve@example.test'],
      subject: 'Re: ' + anchor.subject,
    })
    expect(out.kind).toBe('sent')
    const id = (out as Extract<SendOutcome, { kind: 'sent' }>).result.provider_message_id as string
    expect(calls(r)).toEqual([
      'POST /me/messages/A1/createReply',
      `PATCH /me/messages/${id}`,
      `POST /me/messages/${id}/send`,
    ])
    const sent = r.mailbox.find(ANN.id, id)!.message
    expect(sent.to).toEqual([{ address: 'carol@example.test' }])
    expect(sent.cc).toEqual([{ address: 'dan@example.test' }])
    expect(sent.bcc).toEqual([{ address: 'eve@example.test' }])
    expect(sent.conversationId).toBe(anchor.conversationId)
    expect(sent.props).toEqual({ [CLIENT_REF_PROPERTY]: REF })
    expect(sent.subject).toBe('Re: ' + anchor.subject)
    expect(sent.body).toEqual({ contentType: 'text', content: BODY })
  })

  it('starts one sync after a send (instance <connection>-<epoch minute>), and a refused start is logged and the send is still `sent`', async () => {
    const r = rig()
    expect((await go(r)).kind).toBe('sent')
    expect(r.host.recorded.workflowCreations).toEqual([
      {
        name: 'sync',
        options: { id: `c1-${Math.floor(NOW / MINUTE)}`, params: { connection_id: 'c1' } },
      },
    ])
    const r2 = rig()
    const refusing = {
      ...r2.host,
      workflow: () => ({
        create: async () => {
          throw new TypeError('no binding')
        },
        get: async () => ({}),
      }),
    }
    const out = await send(input(), refusing, { graph: r2.graph, now: () => NOW })
    expect(out.kind).toBe('sent')
    expect(logs.filter((l) => l.includes('c1') && l.includes('TypeError'))).toHaveLength(1)
  })

  it('never starts a sync for a send that did not happen', async () => {
    const r = rig()
    r.mailbox.fail(/^PATCH \/me\/messages/, { status: 400, code: 'ErrorInvalidRequest' })
    expect((await go(r)).kind).toBe('not_sent')
    expect(r.host.recorded.workflowCreations).toEqual([])
  })
})

describe('CHN1133 group 2: the outcomes of a send (D21, D15)', () => {
  const SEND = /^POST \/me\/messages\/[^/]+\/send/
  it('a refresh that answers invalid_grant is reauth_required, the connection is set reauth_required, and no Graph message call was made', async () => {
    const r = rig()
    r.ms.refreshFailures.push({ error: 'invalid_grant' })
    const out = await go(r)
    expect(out).toMatchObject({ kind: 'not_sent', code: 'reauth_required' })
    expect(r.host.recorded.statuses).toEqual([
      { connection_id: 'c1', status: 'reauth_required', reason: 'microsoft_grant_invalid' },
    ])
    expect(calls(r)).toEqual([])
    noLeak(r, out)
  })

  it('a Graph 401 is reauth_required and the helper sets the status', async () => {
    const r = rig()
    r.mailbox.fail(/^POST \/me\/messages$/, { status: 401, code: 'InvalidAuthenticationToken' })
    const out = await go(r)
    expect(out).toMatchObject({ kind: 'not_sent', code: 'reauth_required' })
    expect(r.host.recorded.statuses.map((s) => s.status)).toEqual(['reauth_required'])
    noLeak(r, out)
  })

  it('a 403 ErrorAccessDenied (a revoked consent) is permission_missing with the connection set reauth_required, and another 403 code is permission_missing too, the draft deleted', async () => {
    const r = rig()
    r.mailbox.fail(/^PATCH \/me\/messages/, { status: 403, code: 'ErrorAccessDenied' })
    expect(await go(r)).toMatchObject({ kind: 'not_sent', code: 'permission_missing' })
    expect(r.host.recorded.statuses).toEqual([
      { connection_id: 'c1', status: 'reauth_required', reason: 'microsoft_consent_revoked' },
    ])
    expect(drafts(r)).toEqual([])
    const r2 = rig()
    r2.mailbox.fail(/^PATCH \/me\/messages/, { status: 403, code: 'ErrorItemNotFound' })
    expect(await go(r2)).toMatchObject({ kind: 'not_sent', code: 'permission_missing' })
    expect(r2.host.recorded.statuses).toEqual([])
    expect(drafts(r2)).toEqual([])
  })

  // [[CHN1163]] D30 (1163.6): the address is wrong, not the grant: provider_rejected naming send_as_denied, the draft gone, the status untouched.
  it('ErrorSendAsDenied, at the patch or at send, as a 403 or a 400, is provider_rejected naming send_as_denied; no address or token, the draft deleted, no status set', async () => {
    const cases: Array<[string, RegExp, number]> = [
      ['patch 403', /^PATCH \/me\/messages/, 403],
      ['patch 400', /^PATCH \/me\/messages/, 400],
      ['send 403', SEND, 403],
      ['send 400', SEND, 400],
    ]
    for (const [name, pattern, status] of cases) {
      const r = rig()
      r.mailbox.fail(pattern, { status, code: 'ErrorSendAsDenied' })
      const out = await go(r)
      expect(out, name).toMatchObject({ kind: 'not_sent', code: 'provider_rejected' })
      expect((out as { message?: string }).message, name).toContain('send_as_denied')
      noLeak(r, out)
      expect(drafts(r), name).toEqual([])
      expect(r.host.recorded.statuses, name).toEqual([])
    }
  })

  it('an anchor that is gone (createReply 404) is anchor_missing, and nothing is left behind', async () => {
    const r = rig()
    const out = await go(r, { provider_anchor_id: 'GONE', provider_thread_id: 'conv-x' })
    expect(out).toMatchObject({ kind: 'not_sent', code: 'anchor_missing' })
    expect(drafts(r)).toEqual([])
    expect(calls(r)).toEqual(['POST /me/messages/GONE/createReply'])
  })

  it('a 400 is provider_rejected and names Graph’s code, never the body or an address; the draft is deleted', async () => {
    const r = rig()
    // no recipients: Graph's `send` answers 400 ErrorInvalidRecipients
    const out = await go(r, { to: [] })
    expect(out).toMatchObject({ kind: 'not_sent', code: 'provider_rejected' })
    expect((out as { message?: string }).message).toContain('ErrorInvalidRecipients')
    noLeak(r, out)
    expect(drafts(r)).toEqual([])
  })

  it('429 and 503 are retryable with Retry-After in milliseconds, the draft deleted', async () => {
    const r = rig()
    r.mailbox.fail(/^PATCH \/me\/messages/, {
      status: 429,
      code: 'ApplicationThrottled',
      headers: { 'retry-after': '7' },
    })
    expect(await go(r)).toMatchObject({ kind: 'not_sent', code: 'retryable', retryAfterMs: 7000 })
    expect(drafts(r)).toEqual([])
    const r2 = rig()
    r2.mailbox.fail(SEND, { status: 503, code: 'ServiceNotAvailable', headers: { 'retry-after': '3' } })
    expect(await go(r2)).toMatchObject({ kind: 'not_sent', code: 'retryable', retryAfterMs: 3000 })
    expect(drafts(r2)).toEqual([])
    const r3 = rig()
    r3.mailbox.fail(SEND, { status: 429, code: 'ApplicationThrottled' })
    const bare = await go(r3)
    expect(bare).toMatchObject({ kind: 'not_sent', code: 'retryable' })
    expect(bare).not.toHaveProperty('retryAfterMs')
  })

  it('a 5xx or a timeout on send itself is unknown and the draft is kept (it is the evidence reconcile reads)', async () => {
    const r = rig()
    r.mailbox.fail(SEND, { status: 500, code: 'ErrorInternalServerError' })
    const out = await go(r)
    expect(out.kind).toBe('unknown')
    expect(drafts(r)).toHaveLength(1)
    noLeak(r, out)
    const r2 = rig()
    r2.mailbox.fail(SEND, { status: 0, network: true })
    expect((await go(r2)).kind).toBe('unknown')
    expect(drafts(r2)).toHaveLength(1)
    expect(r2.host.recorded.workflowCreations).toEqual([])
  })

  it('a 5xx or a dropped connection before send is retryable, not unknown (nothing was sent), and deletes the draft', async () => {
    const r = rig()
    r.mailbox.fail(/^PATCH \/me\/messages/, { status: 502, code: 'ErrorInternalServerError' })
    expect(await go(r)).toMatchObject({ kind: 'not_sent', code: 'retryable' })
    expect(drafts(r)).toEqual([])
    const r2 = rig()
    r2.mailbox.fail(/createReply$/, { status: 0, network: true })
    const anchor = message({ id: 'A1' })
    r2.mailbox.add(ANN.id, 'inbox', anchor)
    expect(await go(r2, { provider_anchor_id: 'A1', provider_thread_id: anchor.conversationId })).toMatchObject({
      kind: 'not_sent',
      code: 'retryable',
    })
  })

  it('a token endpoint that is down is retryable and changes no status', async () => {
    const r = rig()
    r.ms.refreshFailures.push({ status: 503 })
    expect(await go(r)).toMatchObject({ kind: 'not_sent', code: 'retryable' })
    expect(r.host.recorded.statuses).toEqual([])
  })

  it('a refusal at the patch deletes the draft, and so does one at send that is definite (a 4xx other than 404)', async () => {
    const r = rig()
    r.mailbox.fail(/^PATCH \/me\/messages/, { status: 400, code: 'ErrorInvalidRequest' })
    expect(await go(r)).toMatchObject({ kind: 'not_sent', code: 'provider_rejected' })
    expect(drafts(r)).toEqual([])
    const r2 = rig()
    r2.mailbox.fail(SEND, { status: 400, code: 'ErrorMessageSizeExceeded' })
    const out = await go(r2)
    expect(out).toMatchObject({ kind: 'not_sent', code: 'provider_rejected' })
    expect((out as { message?: string }).message).toContain('ErrorMessageSizeExceeded')
    expect(drafts(r2)).toEqual([])
  })

  it('a delete that itself fails does not change the outcome', async () => {
    const r = rig()
    r.mailbox.fail(/^PATCH \/me\/messages/, { status: 400, code: 'ErrorInvalidRequest' })
    r.mailbox.fail(/^DELETE \/me\/messages/, { status: 500 })
    expect(await go(r)).toMatchObject({ kind: 'not_sent', code: 'provider_rejected' })
  })
})

describe('CHN1133 group 3: reconcile (D22)', () => {
  const FILTER = (ref: string) =>
    `singleValueExtendedProperties/Any(ep: ep/id eq '${CLIENT_REF_PROPERTY}' and ep/value eq '${ref}')`
  const seed = (r: Rig, over: { isDraft?: boolean; ref?: string; folder?: 'sentitems' | 'drafts' } = {}) => {
    const m = message({
      id: over.isDraft ? 'D1' : 'S1',
      isDraft: over.isDraft ?? false,
      props: { [CLIENT_REF_PROPERTY]: over.ref ?? REF },
    })
    r.mailbox.add(ANN.id, over.folder ?? (over.isDraft ? 'drafts' : 'sentitems'), m)
    return m
  }

  it('a message that is not a draft is found, with its immutable id', async () => {
    const r = rig()
    seed(r)
    expect(await recon(r)).toEqual({ kind: 'found', result: { provider_message_id: 'S1' } })
  })

  it('a still-draft is deleted and the answer is not_found', async () => {
    const r = rig()
    seed(r, { isDraft: true })
    expect(await recon(r)).toEqual({ kind: 'not_found' })
    expect(r.mailbox.find(ANN.id, 'D1')).toBeUndefined()
  })

  it('nothing found is unknown (a duplicate email is the risk), also when another send’s message exists', async () => {
    const r = rig()
    expect(await recon(r)).toEqual({ kind: 'unknown' })
    seed(r, { ref: '0190b2c4-0000-7000-8000-0000000000ff@vibase.invalid' })
    expect(await recon(r)).toEqual({ kind: 'unknown' })
    expect(r.mailbox.find(ANN.id, 'S1')).toBeDefined()
  })

  it('a Graph failure (5xx, 401) is unknown, and a draft that cannot be deleted is unknown too', async () => {
    const r = rig()
    seed(r)
    r.mailbox.fail(/^GET \/me\/messages\?/, { status: 500 })
    expect(await recon(r)).toEqual({ kind: 'unknown' })
    const r2 = rig()
    seed(r2)
    r2.mailbox.fail(/^GET \/me\/messages\?/, { status: 401, code: 'InvalidAuthenticationToken' })
    expect(await recon(r2)).toEqual({ kind: 'unknown' })
    const r3 = rig()
    seed(r3, { isDraft: true })
    r3.mailbox.fail(/^DELETE \/me\/messages/, { status: 500 })
    expect(await recon(r3)).toEqual({ kind: 'unknown' })
    expect(r3.mailbox.find(ANN.id, 'D1')).toBeDefined()
  })

  it('asks across the mailbox with the fixed property set and the client_ref exactly, quoting a quote', async () => {
    const r = rig()
    seed(r)
    await recon(r)
    const get = r.ms.graphCalls.find((c) => c.method === 'GET' && c.path.startsWith('/me/messages?'))!
    const url = new URL(`https://graph.microsoft.com/v1.0${get.path}`)
    expect(url.pathname).toBe('/v1.0/me/messages')
    expect(url.searchParams.get('$filter')).toBe(FILTER(REF))
    expect(get.prefer).toBe('IdType="ImmutableId"')
    const r2 = rig()
    const odd = "0190b2c4-0000-7000-8000-000000000002@o'neil.invalid"
    r2.mailbox.add(ANN.id, 'sentitems', message({ id: 'S2', props: { [CLIENT_REF_PROPERTY]: odd } }))
    expect(await reconcile({ ...input(), client_ref: odd }, r2.host, { graph: r2.graph, now: () => NOW })).toEqual({
      kind: 'found',
      result: { provider_message_id: 'S2' },
    })
  })

  it('a sent message beats a draft of the same send, and answers `found`', async () => {
    const r = rig()
    seed(r)
    r.mailbox.add(ANN.id, 'drafts', message({ id: 'D9', isDraft: true, props: { [CLIENT_REF_PROPERTY]: REF } }))
    expect(await recon(r)).toEqual({ kind: 'found', result: { provider_message_id: 'S1' } })
  })

  it('finds what send left: a send answered 5xx after it took effect is found by reconcile, a draft left by a 5xx before it is not_found', async () => {
    const r = rig()
    r.mailbox.fail(/^POST \/me\/messages\/[^/]+\/send/, { status: 500, applied: true })
    expect((await go(r)).kind).toBe('unknown')
    const found: ReconcileOutcome = await recon(r)
    expect(found).toMatchObject({ kind: 'found' })
    const r2 = rig()
    r2.mailbox.fail(/^POST \/me\/messages\/[^/]+\/send/, { status: 500 })
    expect((await go(r2)).kind).toBe('unknown')
    expect(await recon(r2)).toEqual({ kind: 'not_found' })
    expect(drafts(r2)).toEqual([])
  })
})
