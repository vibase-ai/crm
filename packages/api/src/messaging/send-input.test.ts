import { describe, expect, it } from 'vitest'
import { PHONE_REFUSAL, sendInput } from './send-input.js'

const base = {
  connection_id: '019a0000-0000-7000-8000-000000000001',
  mode: 'new',
  subject: 'Hello 世界',
  to: ['a@example.test'],
  body: 'héllo\n世界',
}
describe('Gmail send input contract', () => {
  it('normalises and deduplicates recipients across To Cc Bcc in precedence order', () => {
    expect(
      sendInput.parse({
        ...base,
        to: [' A@Example.Test ', 'a@example.test'],
        cc: ['a@example.test', 'b@example.test'],
        bcc: ['B@example.test', 'c@example.test'],
      }),
    ).toMatchObject({ to: ['a@example.test'], cc: ['b@example.test'], bcc: ['c@example.test'] })
  })
  it.each([
    { mode: 'reply' },
    { mode: 'reply', thread_id: base.connection_id },
    { thread_id: base.connection_id },
    { subject: undefined },
    { to: [] },
    { to: ['not an address'] },
    { to: ['a@example.test\r\nBcc:x@example.test'] },
    { subject: 'hi\nBcc:x' },
    { body: '😀'.repeat(16385) },
    { to: Array.from({ length: 51 }, (_, i) => `a${i}@example.test`) },
    { attachments: [] },
  ])('refuses invalid or incompatible send fields %j', (patch) =>
    expect(sendInput.safeParse({ ...base, ...patch }).success).toBe(false),
  )
  it('accepts exact UTF-8 body boundary and explicit reply without subject', () => {
    expect(sendInput.safeParse({ ...base, body: '😀'.repeat(16384) }).success).toBe(true)
    expect(sendInput.safeParse({ ...base, subject: '界'.repeat(332) }).success).toBe(true)
    expect(sendInput.safeParse({ ...base, subject: '界'.repeat(333) }).success).toBe(false)
    const { subject: _subject, ...reply } = base
    expect(sendInput.parse({ ...reply, mode: 'reply', thread_id: base.connection_id })).toMatchObject({
      mode: 'reply',
      body: base.body,
    })
  })
})

// [[CHN1151]] D1: `to` takes an email or an E.164 phone; cc and bcc stay email only.
describe('the recipient forms of `to`', () => {
  const to = (...v: string[]) => sendInput.safeParse({ ...base, to: v })
  it.each([
    ['+1 (555) 010-0200', '+15550100200'],
    ['+44.20.7946.0958', '+442079460958'],
    [' +15550100200 ', '+15550100200'],
  ])('normalises the phone %j to %j', (entry, bare) => {
    expect(to(entry).data?.to).toEqual([bare])
  })
  it.each(['+1555', '+1555010020012345678', '+0155501002', '+1555abc0200', '+', '+ 1 2'])(
    'refuses the + entry %j with the phone message',
    (entry) => {
      const out = to(entry)
      expect(out.success).toBe(false)
      expect(out.error?.issues[0]?.message).toBe(PHONE_REFUSAL)
    },
  )
  it('keeps a + entry with an @ as an email, lower-cased', () => {
    expect(to('+Tag@Example.test').data?.to).toEqual(['+tag@example.test'])
  })
  it('refuses a bare national number with the email message', () => {
    const out = to('5550100200')
    expect(out.success).toBe(false)
    expect(out.error?.issues[0]?.message).toBe('Invalid email address')
  })
  it('deduplicates across both forms', () => {
    expect(to('+1 555 0100 200', '+15550100200', 'a@example.test', 'A@example.test').data?.to).toEqual([
      '+15550100200',
      'a@example.test',
    ])
  })
  it('answers a too-long email in to exactly as in cc', () => {
    const long = `${'a'.repeat(250)}@example.test`
    const messages = (field: string) =>
      sendInput.safeParse({ ...base, [field]: [long] }).error?.issues.map((i) => i.message)
    expect(messages('to')?.length).toBeGreaterThan(0)
    expect(messages('to')).toEqual(messages('cc'))
  })
  it.each(['cc', 'bcc'])('refuses a phone in %s with the email message', (field) => {
    const out = sendInput.safeParse({ ...base, [field]: ['+15550100200'] })
    expect(out.success).toBe(false)
    expect(out.error?.issues[0]?.message).toBe('Invalid email address')
  })
})
