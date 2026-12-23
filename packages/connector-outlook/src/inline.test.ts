import { beforeEach, describe, expect, it } from 'vitest'
import { createFakeStep } from './fake-step.js'
import { ANN, message, resetMessages, rig, type Rig } from './rig.js'
import { fetchMessage } from './read.js'
import { runSync } from './sync.js'
import type { FakeFileAttachment } from './fixtures.js'

// [[CHN1133]] group 5 ([[CHN211]] D16, planner decision 1133.2): an inline file attachment gets its `content_id` by one documented per-attachment read (https://learn.microsoft.com/en-us/graph/api/attachment-get, example 1), never on the attachment
// list (1132.26: `contentId` is not a property of the base type, so selecting it there is a 400). The read is tolerant: a refusal or no value leaves `content_id` null and is counted, and never fails the message.
beforeEach(() => resetMessages())

const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3])
const inline = (over: Partial<FakeFileAttachment> = {}): FakeFileAttachment => ({
  id: 'AT1',
  name: 'logo.png',
  contentType: 'image/png',
  bytes: PNG,
  isInline: true,
  contentId: '<cid-1@mail.example>',
  ...over,
})
const file = (): FakeFileAttachment => ({
  id: 'AT2',
  name: 'report.txt',
  contentType: 'text/plain',
  bytes: new TextEncoder().encode('report'),
  isInline: false,
})
const seed = (r: Rig, ...attachments: FakeFileAttachment[]) => {
  const m = message({ id: 'M1', attachments })
  r.mailbox.add(ANN.id, 'inbox', m)
  return m
}
const read = async (r: Rig) => {
  const got = await fetchMessage(r.graph, r.host, 'c1', 'inbox', 'M1')
  if (got.kind !== 'mapped') throw new Error(`not mapped: ${JSON.stringify(got)}`)
  return got as typeof got & { contentIdUnread?: number }
}
const attachmentGets = (r: Rig) =>
  r.ms.graphCalls.filter((c) => /^\/me\/messages\/M1\/attachments\/[^/?]+(\?|$)/.test(c.path)).map((c) => c.path)

describe('CHN1133 group 5: inline content_id (1133.2)', () => {
  it('an inline file attachment is captured with the content id Graph answers, without its angle brackets as Gmail stores it, and its bytes', async () => {
    const r = rig()
    seed(r, inline(), file())
    const got = await read(r)
    const [image, text] = got.message.attachments
    expect(image).toMatchObject({ name: 'logo.png', inline: true, content_id: 'cid-1@mail.example' })
    expect([...image!.bytes]).toEqual([...PNG])
    expect(text).toMatchObject({ name: 'report.txt', inline: false, content_id: null })
    expect(got.contentIdUnread).toBe(0)
  })

  it('a bare content id stays as it is, and the list still selects only base properties', async () => {
    const r = rig()
    seed(r, inline({ contentId: 'cid-2@mail.example' }))
    expect((await read(r)).message.attachments[0]).toMatchObject({ content_id: 'cid-2@mail.example' })
    const list = r.ms.graphCalls.find((c) => /^\/me\/messages\/M1\/attachments\?/.test(c.path))!
    expect(decodeURIComponent(list.path)).not.toContain('contentId')
  })

  it('reads one attachment per inline file and asks no extra for a file that is not inline', async () => {
    const r = rig()
    seed(r, inline(), file())
    await read(r)
    expect(attachmentGets(r)).toEqual(['/me/messages/M1/attachments/AT1'])
    const r2 = rig()
    seed(r2, file())
    await read(r2)
    expect(attachmentGets(r2)).toEqual([])
  })

  it('a refusal (400) leaves content_id null, still captures the message and its bytes, and counts it', async () => {
    const r = rig()
    seed(r, inline(), file())
    r.mailbox.fail(/^GET \/me\/messages\/M1\/attachments\/AT1$/, { status: 400, code: 'RequestBroker--ParseUri' })
    const got = await read(r)
    expect(got.message.attachments).toHaveLength(2)
    expect(got.message.attachments[0]).toMatchObject({ inline: true, content_id: null })
    expect([...got.message.attachments[0]!.bytes]).toEqual([...PNG])
    expect(got.contentIdUnread).toBe(1)
  })

  it('no value (null), a throttle, a server error and a dropped connection all leave null and count, never failing the read', async () => {
    const r = rig()
    seed(r, inline({ contentId: undefined }))
    const none = await read(r)
    expect(none.message.attachments[0]).toMatchObject({ content_id: null })
    expect(none.contentIdUnread).toBe(1)
    for (const answer of [
      { status: 429, headers: { 'retry-after': '5' } },
      { status: 503 },
      { status: 0, network: true as const },
    ]) {
      const r2 = rig()
      seed(r2, inline())
      r2.mailbox.fail(/^GET \/me\/messages\/M1\/attachments\/AT1$/, answer)
      const got = await read(r2)
      expect(got.message.attachments[0]).toMatchObject({ content_id: null })
      expect(got.contentIdUnread).toBe(1)
    }
  })

  it('an inline attachment over the read cap is not read for its content id: null, counted, bytes still captured', async () => {
    const r = rig()
    seed(r, inline({ size: 2 * 1024 * 1024 }))
    const got = await read(r)
    expect(got.message.attachments[0]).toMatchObject({ content_id: null })
    expect(got.contentIdUnread).toBe(1)
    expect(attachmentGets(r)).toEqual([])
  })

  it('a sync run counts the unread content ids in its summary and still captures the message with the one it read', async () => {
    const r = rig()
    r.mailbox.add(
      ANN.id,
      'inbox',
      message({ id: 'M1', attachments: [inline(), inline({ id: 'AT3', contentId: undefined })] }),
    )
    const step = createFakeStep()
    const out = await runSync(
      { payload: { connection_id: 'c1' }, timestamp: new Date(r.clock.now), instanceId: 'c1-1' },
      step.step,
      r.host,
      r.deps,
    )
    expect(out).toMatchObject({ captured: 1, skipped: { content_id_unread: 1 } })
    const captured = r.host.recorded.captures.flatMap((c) => c.messages)
    expect(captured).toHaveLength(1)
    expect(captured[0]!.attachments.map((a) => a.content_id)).toEqual(['cid-1@mail.example', null])
  })
})
