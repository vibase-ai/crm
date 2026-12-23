import { describe, expect, it } from 'vitest'
import { graphMessage, type FakeMessage } from './fixtures.js'
import { ATTACHMENT_MAX_BYTES, mapMessage, type Folder } from './map.js'
import { MESSAGE_MAX_BYTES, fetchMessage } from './read.js'
import { ANN, T0, fill, message, resetMessages, rig } from './rig.js'

// [[CHN1132]] group 1 ([[CHN211]] D16): the mapping, from synthetic Graph shapes written from Microsoft's documented `message`, `internetMessageHeader` and `fileAttachment` forms (`fixtures.ts` cites each page).
const bytes = (s: string) => new TextEncoder().encode(s)
const map = (m: FakeMessage, folder: Folder = 'inbox') =>
  mapMessage({ connectionId: 'c1', folder, message: graphMessage(m, false), mime: bytes('MIME'), attachments: [] })
const mapped = (m: FakeMessage, folder: Folder = 'inbox') => {
  const r = map(m, folder)
  if (r.kind !== 'mapped') throw new Error(`skipped: ${r.reason}`)
  return r.message
}

describe('CHN1132 group 1: the mapping', () => {
  it('keys: the immutable id, conversationId, internetMessageId without brackets, and the fallback id', () => {
    const m = message({ id: 'AAMk-imm=', conversationId: 'AAQk-conv=', internetMessageId: '<abc.123@contoso.test>' })
    expect(mapped(m)).toMatchObject({
      provider_message_id: 'AAMk-imm=',
      provider_thread_id: 'AAQk-conv=',
      external_id: 'abc.123@contoso.test',
      fallback_external_id: 'outlook:c1:AAMk-imm=',
    })
  })

  it('a message with no internetMessageId is keyed outlook:<connection id>:<immutable id>', () => {
    const m = mapped(message({ id: 'AAMk-2', internetMessageId: null }))
    expect(m.external_id).toBe('outlook:c1:AAMk-2')
    expect(m.fallback_external_id).toBe('outlook:c1:AAMk-2')
  })

  it('in_reply_to and thread_hints come from the headers, at most 20, nearest first', () => {
    const refs = Array.from({ length: 25 }, (_, i) => `<r${i + 1}@x>`).join(' ')
    const m = mapped(
      message({
        headers: [
          { name: 'Received', value: 'from somewhere' },
          { name: 'in-reply-to', value: '<r25@x>' },
          { name: 'References', value: refs },
        ],
      }),
    )
    expect(m.in_reply_to).toBe('r25@x')
    expect(m.thread_hints).toHaveLength(20)
    expect(m.thread_hints.slice(0, 3)).toEqual(['r25@x', 'r24@x', 'r23@x'])
    expect(mapped(message({ headers: [] })).in_reply_to).toBeNull()
    expect(mapped(message({ headers: [] })).thread_hints).toEqual([])
  })

  it('occurred_at is sentDateTime in Sent Items and receivedDateTime in the Inbox', () => {
    const m = message({ receivedDateTime: '2026-12-01T10:00:00Z', sentDateTime: '2026-12-01T09:59:00Z' })
    expect(Date.parse(mapped(m, 'inbox').occurred_at)).toBe(Date.parse('2026-12-01T10:00:00Z'))
    expect(Date.parse(mapped(m, 'sent').occurred_at)).toBe(Date.parse('2026-12-01T09:59:00Z'))
  })

  it('participants of all four roles, with names; none without an address', () => {
    const m = mapped(
      message({
        from: { name: 'Bob', address: 'bob@example.test' },
        to: [{ name: 'Ann', address: 'ann@contoso.com' }],
        cc: [{ address: 'cc@example.test' }],
        bcc: [{ name: 'Hidden', address: 'bcc@example.test' }, { address: '' }],
      }),
    )
    expect(m.participants).toEqual([
      { kind: 'email', value: 'bob@example.test', name: 'Bob', role: 'from' },
      { kind: 'email', value: 'ann@contoso.com', name: 'Ann', role: 'to' },
      { kind: 'email', value: 'cc@example.test', role: 'cc' },
      { kind: 'email', value: 'bcc@example.test', name: 'Hidden', role: 'bcc' },
    ])
  })

  it('sent_by_connection only for Sent Items', () => {
    const m = message()
    expect(mapped(m, 'inbox').sent_by_connection).toBe(false)
    expect(mapped(m, 'sent').sent_by_connection).toBe(true)
  })

  it('an HTML body is html with a plain-text rendition; a text body is text and has no html', () => {
    const h = mapped(
      message({
        body: { contentType: 'html', content: '<html><body><p>Hello <b>Ann</b></p><p>Bye</p></body></html>' },
      }),
    )
    expect(h.html).toContain('<b>Ann</b>')
    expect(h.text).toContain('Hello Ann')
    expect(h.text).toContain('Bye')
    expect(h.text).not.toContain('<')
    const t = mapped(message({ body: { contentType: 'text', content: 'plain words' } }))
    expect(t.text).toBe('plain words')
    expect('html' in t).toBe(false)
  })

  it('the original is the MIME as an eml', () => {
    const m = mapped(message())
    expect(m.original.ext).toBe('eml')
    expect(m.original.content_type).toBe('message/rfc822')
    expect(new TextDecoder().decode(m.original.bytes)).toBe('MIME')
  })

  it('a draft and a message with no sender are skipped, not captured', () => {
    expect(map(message({ isDraft: true }))).toEqual({ kind: 'skipped', reason: 'draft' })
    expect(map(message({ from: null }))).toEqual({ kind: 'skipped', reason: 'no_sender' })
  })
})

describe('CHN1132 group 1: reading one message', () => {
  const setup = () => {
    resetMessages()
    return rig()
  }
  const msgCalls = (r: ReturnType<typeof rig>) => r.ms.graphCalls.filter((c) => c.path.startsWith('/me/messages'))

  it('reads the message without attachment bytes and with its size, then the attachment list, the MIME and each attachment, every request with Prefer IdType ImmutableId', async () => {
    const r = setup()
    const [m] = fill(r, 'inbox', 1, {
      attachments: [{ id: 'A1', name: 'a.txt', contentType: 'text/plain', bytes: bytes('hello'), isInline: false }],
    })
    const got = await fetchMessage(r.graph, r.host, 'c1', 'inbox', m!.id)
    expect(got.kind).toBe('mapped')
    const calls = msgCalls(r)
    expect(calls.map((c) => c.path.split('?')[0])).toEqual([
      `/me/messages/${m!.id}`,
      `/me/messages/${m!.id}/attachments`,
      `/me/messages/${m!.id}/$value`,
      `/me/messages/${m!.id}/attachments/A1/$value`,
    ])
    const first = new URL(`https://x${calls[0]!.path}`)
    // no attachment expansion (it carries every file's bytes inline), and the message size asked for (PidTagMessageSize)
    expect(first.searchParams.get('$expand')).toBe("singleValueExtendedProperties($filter=id eq 'Integer 0x0E08')")
    expect(first.searchParams.get('$select')).not.toContain('attachments')
    const list = new URL(`https://x${calls[1]!.path}`)
    // only the base attachment's properties: `contentId` belongs to fileAttachment, and a select of it is a 400 from Graph
    expect(list.searchParams.get('$select')!.split(',')).toEqual(['id', 'name', 'contentType', 'size', 'isInline'])
    expect(list.searchParams.get('$select')).not.toContain('contentBytes')
    expect(calls.every((c) => /IdType="ImmutableId"/.test(c.prefer ?? ''))).toBe(true)
    expect(calls[0]!.prefer).toContain('outlook.body-content-type="html"')
    if (got.kind !== 'mapped') return
    expect(got.message.attachments).toEqual([
      { name: 'a.txt', mime_type: 'text/plain', bytes: bytes('hello'), inline: false, content_id: null },
    ])
    expect(new TextDecoder().decode(got.message.original.bytes)).toBe(m!.mime)
  })

  it('a message with no attachments makes no list request', async () => {
    const r = setup()
    const [m] = fill(r, 'inbox', 1)
    await fetchMessage(r.graph, r.host, 'c1', 'inbox', m!.id)
    expect(msgCalls(r).map((c) => c.path.split('?')[0])).toEqual([
      `/me/messages/${m!.id}`,
      `/me/messages/${m!.id}/$value`,
    ])
  })

  it('attachments are read one at a time, in order, each from its own /$value, and an inline one’s contentId by one more read of that attachment after its bytes (CHN1133)', async () => {
    const r = setup()
    r.mailbox.holdMs = 3
    const [m] = fill(r, 'inbox', 1, {
      attachments: [
        { id: 'A1', name: 'big.bin', contentType: 'application/octet-stream', bytes: bytes('BIGDATA') },
        {
          id: 'A2',
          name: 'logo.png',
          contentType: 'image/png',
          bytes: bytes('PNG'),
          isInline: true,
          contentId: '<logo@x>',
        },
      ],
    })
    const got = await fetchMessage(r.graph, r.host, 'c1', 'inbox', m!.id)
    if (got.kind !== 'mapped') throw new Error('not mapped')
    expect(
      got.message.attachments.map((a) => [a.name, new TextDecoder().decode(a.bytes), a.inline, a.content_id]),
    ).toEqual([
      ['big.bin', 'BIGDATA', false, null],
      ['logo.png', 'PNG', true, 'logo@x'],
    ])
    expect(
      msgCalls(r)
        .filter((c) => c.path.includes('/attachments/'))
        .map((c) => c.path),
    ).toEqual([
      `/me/messages/${m!.id}/attachments/A1/$value`,
      `/me/messages/${m!.id}/attachments/A2/$value`,
      `/me/messages/${m!.id}/attachments/A2`,
    ])
    expect(r.mailbox.maxInFlight).toBe(1)
  })

  it('an attachment over ATTACHMENT_MAX_BYTES is skipped without being fetched; item and reference attachments are skipped', async () => {
    const r = setup()
    const [m] = fill(r, 'inbox', 1, {
      attachments: [
        {
          id: 'A1',
          name: 'huge.bin',
          contentType: 'application/octet-stream',
          bytes: bytes('x'),
          omitBytes: true,
          size: ATTACHMENT_MAX_BYTES + 1,
        },
        { kind: 'item', id: 'A2', name: 'forwarded message' },
        { kind: 'reference', id: 'A3', name: 'on onedrive' },
        { id: 'A4', name: 'ok.txt', contentType: 'text/plain', bytes: bytes('ok') },
      ],
      size: 1000,
    })
    const got = await fetchMessage(r.graph, r.host, 'c1', 'inbox', m!.id)
    if (got.kind !== 'mapped') throw new Error('not mapped')
    expect(got.message.attachments.map((a) => a.name)).toEqual(['ok.txt'])
    expect(r.ms.graphCalls.some((c) => c.path.includes('/attachments/A1/$value'))).toBe(false)
    expect(
      r.ms.graphCalls.some(
        (c) => c.path.includes('/attachments/A2/$value') || c.path.includes('/attachments/A3/$value'),
      ),
    ).toBe(false)
  })

  it('a message over 32 MiB is skipped too_large before its attachments or MIME are read', async () => {
    const r = setup()
    const [m] = fill(r, 'inbox', 1, {
      size: MESSAGE_MAX_BYTES + 1,
      attachments: [{ id: 'A1', name: 'a.txt', contentType: 'text/plain', bytes: bytes('x') }],
    })
    expect(await fetchMessage(r.graph, r.host, 'c1', 'inbox', m!.id)).toEqual({ kind: 'skipped', reason: 'too_large' })
    expect(msgCalls(r).map((c) => c.path.split('?')[0])).toEqual([`/me/messages/${m!.id}`])
    // exactly 32 MiB is read
    const [ok] = fill(r, 'inbox', 1, { size: MESSAGE_MAX_BYTES })
    expect((await fetchMessage(r.graph, r.host, 'c1', 'inbox', ok!.id)).kind).toBe('mapped')
  })

  it('a message that is gone (404) is answered gone, not thrown', async () => {
    const r = setup()
    const got = await fetchMessage(r.graph, r.host, 'c1', 'inbox', 'nope')
    expect(got).toEqual({ kind: 'gone' })
    expect(ANN.id).toBeTruthy()
    expect(T0).toBeGreaterThan(0)
  })
})
