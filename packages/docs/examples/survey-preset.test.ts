// The guide "Build a custom connector": its preset-only example, tested as an author tests their own (the verify callback and the normalizer are plain functions).
import { hmac } from '@vibase/connector'
import { describe, expect, it } from 'vitest'
import connector from './survey-preset.js'

const preset = connector.inbound!.survey!
const body = JSON.stringify({
  type: 'response.completed',
  response_id: 'r-1',
  survey: { title: 'Onboarding survey' },
  respondent: { email: 'ann@example.test', name: 'Ann' },
  answers: [
    { question: 'Company', answer: 'Acme' },
    { question: 'Tools you use', answer: ['Gmail', 'Notion'] },
    { question: 'Anything else?', answer: '' },
  ],
})
const bytes = new TextEncoder().encode(body)
const verify = preset.verify as (input: {
  body: Uint8Array
  headers: Headers
  secrets: readonly [string, string?]
}) => Promise<boolean>
const delivery = (raw: string) => ({ content_type: 'application/json', headers: {}, body: raw, json: JSON.parse(raw) })

describe('the survey preset example', () => {
  it('declares one integration and no connection', () => {
    expect(connector).toMatchObject({ id: 'survey' })
    expect(Object.keys(connector.inbound!)).toEqual(['survey'])
    expect('connect' in connector && connector.connect !== undefined).toBe(false)
    expect(preset.event_id).toEqual({ field: 'response_id' })
  })
  it('verifies the base64 HMAC-SHA1 of the raw body, with the current or the previous secret', async () => {
    const signature = await hmac('SHA-1', 'old', bytes, 'base64')
    const headers = new Headers({ 'X-Survey-Signature': signature })
    expect(await verify({ body: bytes, headers, secrets: ['new', 'old'] })).toBe(true)
    expect(await verify({ body: bytes, headers, secrets: ['new'] })).toBe(false)
    expect(await verify({ body: bytes, headers: new Headers(), secrets: ['old'] })).toBe(false)
  })
  it('normalizes a completed response into a form submission and leaves empty answers out', async () => {
    expect(await preset.normalize!(delivery(body))).toEqual({
      form: 'Onboarding survey',
      submitter: { email: 'ann@example.test', name: 'Ann' },
      answers: [
        { name: 'Company', value: 'Acme' },
        { name: 'Tools you use', value: ['Gmail', 'Notion'] },
      ],
    })
  })
  it('refuses any other event type, so the capture call answers normalize_failed', async () => {
    expect(() => preset.normalize!(delivery(JSON.stringify({ type: 'response.started' })))).toThrow(/completed/)
  })
})
