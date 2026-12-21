import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { InboundBody, InboundPreset, InboundVerifyCallback, NormalizedSubmission } from '@vibase/connector'
import tally from './index.js'

// [[API1099]] D34: the Tally preset. The fixture is Tally's own example event (tally.so/help/webhooks, read 2026-12-20), byte for byte: its raw body is not what JSON.stringify would write back (the spacing differs), so only a verify over the raw bytes passes.
const RAW = readFileSync(fileURLToPath(new URL('../test/fixtures/form-response.json', import.meta.url)), 'utf8')
const SECRET = 'a-signing-secret-from-tally'
/** Signed the way Tally signs: base64 of HMAC-SHA256 over the exact bytes, with node:crypto (not the kit's helper). */
const sign = (body: string | Uint8Array, secret = SECRET) => createHmac('sha256', secret).update(body).digest('base64')
const preset = (tally.inbound as Record<string, InboundPreset>).tally!
const verify = preset.verify as InboundVerifyCallback
const bytes = (s: string) => new TextEncoder().encode(s)
const call = (body: string, headers: Record<string, string>, secrets: readonly string[]) =>
  verify({ body: bytes(body), headers: new Headers(headers), secrets: secrets as [string, string?] })

describe('the fixture', () => {
  it('is not its own re-serialisation, so a verify over parsed JSON cannot pass', () => {
    expect(RAW).not.toBe(JSON.stringify(JSON.parse(RAW)))
    expect(JSON.parse(RAW).eventType).toBe('FORM_RESPONSE')
  })
})

describe('API1099 D34 verify: base64 HMAC-SHA256 of the raw body in Tally-Signature', () => {
  const good = { 'tally-signature': sign(RAW) }
  it('is true for the fixture, its signature and the secret', async () => {
    expect(await call(RAW, good, [SECRET])).toBe(true)
  })
  it('is true with the right secret second ([wrong, right]) and first ([right, wrong])', async () => {
    expect(await call(RAW, good, ['not-it', SECRET])).toBe(true)
    expect(await call(RAW, good, [SECRET, 'not-it'])).toBe(true)
  })
  it('is false for a one-byte change of the body', async () => {
    expect(await call(`${RAW.slice(0, 40)}x${RAW.slice(41)}`, good, [SECRET])).toBe(false)
    expect(await call(`${RAW} `, good, [SECRET])).toBe(false)
  })
  it('is false for a signature over the re-serialised JSON', async () => {
    expect(await call(RAW, { 'tally-signature': sign(JSON.stringify(JSON.parse(RAW))) }, [SECRET])).toBe(false)
  })
  it('is false without the header', async () => {
    expect(await call(RAW, {}, [SECRET])).toBe(false)
  })
  it('is false for a sha256= prefixed signature and for a hex signature', async () => {
    expect(await call(RAW, { 'tally-signature': `sha256=${sign(RAW)}` }, [SECRET])).toBe(false)
    const hex = createHmac('sha256', SECRET).update(RAW).digest('hex')
    expect(await call(RAW, { 'tally-signature': hex }, [SECRET])).toBe(false)
  })
  it('is false for an empty secret list, and for a wrong secret', async () => {
    expect(await call(RAW, good, [])).toBe(false)
    expect(await call(RAW, good, ['not-it'])).toBe(false)
  })
  it('reads the header case-insensitively (Headers does) and not another header', async () => {
    expect(await call(RAW, { 'Tally-Signature': sign(RAW) }, [SECRET])).toBe(true)
    expect(await call(RAW, { 'x-tally-signature': sign(RAW) }, [SECRET])).toBe(false)
  })
})

const body = (event: unknown): InboundBody => {
  const text = JSON.stringify(event)
  return { content_type: 'application/json', headers: {}, body: text, json: JSON.parse(text) }
}
const fixtureEvent = () => JSON.parse(RAW) as { eventType: string; data: { formName: string; fields: any[] } }
const normalize = async (b: InboundBody): Promise<NormalizedSubmission> => preset.normalize!(b)
const only = async (field: Record<string, unknown>, more: Record<string, unknown>[] = []) => {
  const e = fixtureEvent()
  e.data.fields = [field, ...more]
  return normalize(body(e))
}

describe('API1099 D34 normalize, the declaration around it', () => {
  it('the event id is the eventId field, and an endpoint may be created unsigned', () => {
    expect(preset.event_id).toEqual({ field: 'eventId' })
    expect(preset.unsigned).toBe(true)
  })
})

describe('API1099 D34 normalize, one case per field type of Tally’s example', () => {
  const answers = async () => {
    const out = await normalize({ content_type: 'application/json', headers: {}, body: RAW, json: JSON.parse(RAW) })
    return { out, by: Object.fromEntries(out.answers.map((a) => [a.name, a.value])) }
  }
  it('the form is the formName', async () => {
    expect((await answers()).out.form).toBe('Webhook payload')
  })
  it('text, long text, number, link, date and time are strings; a number is its decimal text', async () => {
    const { by } = await answers()
    expect(by).toMatchObject({
      Text: 'Hello',
      'Long text': 'Hello world',
      Number: '10',
      Website: 'example.com',
      Date: '2023-06-28',
      Time: '12:00',
      Rating: '4',
      'Linear scale': '7',
    })
  })
  it('hidden and calculated fields are answers by their label', async () => {
    expect((await answers()).by).toMatchObject({ utm_campaign: 'newsletter', Score: '20', Type: 'Hard' })
  })
  it('email and phone are strings', async () => {
    expect((await answers()).by).toMatchObject({ Email: 'alice@example.com', 'Phone number': '+32491223344' })
  })
  it('a dropdown and a multiple choice give the option text of the id, as one string', async () => {
    expect((await answers()).by).toMatchObject({ Dropdown: 'Hard', 'Multiple choice': 'In progress' })
  })
  it('a multi-select gives the option texts in the order of its value', async () => {
    expect((await answers()).by['Multi-select']).toEqual(['Surf', 'Golf'])
  })
  it('a checkbox group is kept as its checked option texts, and its per-option boolean sub-fields are skipped', async () => {
    const { by, out } = await answers()
    expect(by.Checkboxes).toEqual(['Swimming', 'Skiing'])
    expect(out.answers.map((a) => a.name).filter((n) => n.startsWith('Checkboxes'))).toEqual(['Checkboxes'])
  })
  it('a ranking is its option texts in rank order', async () => {
    expect((await answers()).by.Ranking).toEqual(['Pear', 'Apple', 'Banana'])
  })
  it('a file upload and a signature are their urls', async () => {
    const { by } = await answers()
    expect(by['File upload']).toEqual([
      'https://storage.googleapis.com/tally-response-assets-dev/vBXMXN/34fd1ee5-4ead-4929-9a4a-918ac9f0b416/Tally_Icon.png',
    ])
    expect(by.Signature).toEqual([
      'https://storage.googleapis.com/tally-response-assets-dev/vBXMXN/signatures/ca8f2e11-f99a-4042-b872-0888811b8118.png',
    ])
  })
  it('a matrix is one `row: column` string per row', async () => {
    expect((await answers()).by.Matrix).toEqual(['Quality: Satisfied', 'Speed: Neutral'])
  })
  it('the payment sub-fields are strings by their labels', async () => {
    expect((await answers()).by).toMatchObject({
      'Payment (price)': '9',
      'Payment (currency)': 'USD',
      'Payment (name)': 'Alice Smith',
    })
  })
  it('every answer is a core-valid FormAnswer: a name of 1 to 256 characters and a string, or a list of at most 50 strings', async () => {
    const { out } = await answers()
    for (const a of out.answers) {
      expect(a.name.length).toBeGreaterThanOrEqual(1)
      expect(a.name.length).toBeLessThanOrEqual(256)
      const list = Array.isArray(a.value) ? a.value : [a.value]
      expect(list.length).toBeLessThanOrEqual(50)
      for (const v of list) expect(typeof v).toBe('string')
    }
  })
})

describe('API1099 D34 normalize, empty values and names', () => {
  it('an empty value is skipped: null, an empty string, an empty list, an empty matrix and an empty file list', async () => {
    const out = await only({ key: 'k1', label: 'Keep', type: 'INPUT_TEXT', value: 'x' }, [
      { key: 'k2', label: 'Null', type: 'INPUT_TEXT', value: null },
      { key: 'k3', label: 'Empty', type: 'INPUT_TEXT', value: '' },
      { key: 'k4', label: 'List', type: 'MULTI_SELECT', value: [], options: [] },
      { key: 'k5', label: 'Files', type: 'FILE_UPLOAD', value: [] },
      { key: 'k6', label: 'Matrix', type: 'MATRIX', value: {}, rows: [], columns: [] },
    ])
    expect(out.answers).toEqual([{ name: 'Keep', value: 'x' }])
  })
  it('an empty label falls back to the key', async () => {
    const out = await only({ key: 'question_abc', label: '', type: 'INPUT_TEXT', value: 'v' })
    expect(out.answers).toEqual([{ name: 'question_abc', value: 'v' }])
    const missing = await only({ key: 'question_def', type: 'INPUT_TEXT', value: 'w' })
    expect(missing.answers).toEqual([{ name: 'question_def', value: 'w' }])
  })
  it('an option id the field does not list is kept as the id', async () => {
    const out = await only({
      key: 'k',
      label: 'Pick',
      type: 'DROPDOWN',
      value: ['zzz'],
      options: [{ id: 'a', text: 'A' }],
    })
    expect(out.answers).toEqual([{ name: 'Pick', value: 'zzz' }])
  })
})

describe('API1099 D34 normalize, core’s capture limits (1099.14)', () => {
  const text = (label: string, value: unknown, type = 'INPUT_TEXT') => ({
    key: `k_${label.length}`,
    label,
    type,
    value,
  })
  it('a label over 256 characters is cut to 256', async () => {
    const out = await only(text('l'.repeat(300), 'v'))
    expect(out.answers[0]!.name).toBe('l'.repeat(256))
  })
  it('a value over 10,000 characters is cut to 10,000', async () => {
    const out = await only(text('Long', 'x'.repeat(10_050), 'TEXTAREA'))
    expect(out.answers[0]!.value).toBe('x'.repeat(10_000))
  })
  it('a list over 50 entries is cut to 50, and each entry to 10,000 characters', async () => {
    const out = await only(text('Many', [...Array.from({ length: 60 }, (_, i) => `u${i}`)], 'MULTI_SELECT'))
    expect(out.answers[0]!.value).toHaveLength(50)
    const files = await only(text('F', [{ url: 'u'.repeat(10_020) }], 'FILE_UPLOAD'))
    expect((files.answers[0]!.value as string[])[0]).toHaveLength(10_000)
  })
  it('more than 200 fields give 200 answers, the first 200', async () => {
    const [first, ...rest] = Array.from({ length: 230 }, (_, i) => ({
      key: `k${i}`,
      label: `Q${i}`,
      type: 'INPUT_TEXT',
      value: `v${i}`,
    }))
    const out = await only(first!, rest)
    expect(out.answers).toHaveLength(200)
    expect(out.answers[199]!.name).toBe('Q199')
  })
  it('a form name over 200 characters is cut to 200, and one of spaces is no form', async () => {
    const e = fixtureEvent()
    e.data.formName = 'f'.repeat(250)
    expect((await normalize(body(e))).form).toBe('f'.repeat(200))
    e.data.formName = '   '
    expect((await normalize(body(e))).form).toBeUndefined()
  })
})

describe('API1099 D34 normalize, the submitter', () => {
  const email = (value: string, label = 'Email') => ({ key: `e_${value}`, label, type: 'INPUT_EMAIL', value })
  const phone = (value: string) => ({ key: `p_${value}`, label: 'Phone', type: 'INPUT_PHONE_NUMBER', value })
  const text = { key: 't', label: 'Text', type: 'INPUT_TEXT', value: 'x' }
  it('is the first INPUT_EMAIL value, with no name', async () => {
    const out = await only(text, [email('first@example.com'), email('second@example.com'), phone('+1555')])
    expect(out.submitter).toEqual({ email: 'first@example.com' })
  })
  it('is the first INPUT_PHONE_NUMBER when there is no email, with no name', async () => {
    expect((await only(text, [phone('+32491223344'), phone('+1555')])).submitter).toEqual({ phone: '+32491223344' })
    expect((await only(text, [email('')])).submitter).toBeUndefined()
  })
  it('is absent when the form has neither', async () => {
    const out = await only(text)
    expect(out.submitter).toBeUndefined()
    expect(Object.keys(out)).not.toContain('submitter')
  })
  it('is the example’s email, alice@example.com', async () => {
    expect((await normalize(body(fixtureEvent()))).submitter).toEqual({ email: 'alice@example.com' })
  })
})

describe('API1099 D34 normalize, what it refuses', () => {
  it.each(['FORM_RESPONSE_UPDATED', 'form_response', '', undefined])(
    'an event of type %s throws',
    async (eventType) => {
      const e = { ...fixtureEvent(), eventType }
      await expect(normalize(body(e))).rejects.toThrow(/FORM_RESPONSE/)
    },
  )
  it('a body that is not an event with data.fields throws', async () => {
    await expect(normalize(body({ eventType: 'FORM_RESPONSE' }))).rejects.toThrow(/fields/)
    await expect(normalize({ content_type: 'text/plain', headers: {}, body: 'nope' })).rejects.toThrow()
  })
  it('reads the stored text when the delivery has no parsed json', async () => {
    const out = await normalize({ content_type: 'application/json', headers: {}, body: RAW })
    expect(out.form).toBe('Webhook payload')
  })
})
