// Test-only: never import from non-test code. The test connectors of [[API1093]]: plain objects of the shape `InstalledConnector` asks for, with no `connect`, `channels` or `capabilities` (a connector that only contributes presets, D33),
// and their controls. The callback preset verifies a base64 HMAC-SHA256 of the raw body in `X-Acme-Sig` under any of its secrets, and `controls.verify` makes it answer false, throw, hang or answer late. The normalizer reads a
// JSON delivery `{ form?, email?, phone?, name?, answers?, mode? }` and `mode` picks a misbehaviour. Everything the callback and the normalizer were given is recorded in `controls.calls`.
import { createHmac } from 'node:crypto'
import type { InstalledConnector } from '../connections/installed.js'

export interface PresetControls {
  /** What the callback does: `ok` checks the signature as a provider would; the others are faults. */
  verify: 'ok' | 'false' | 'throw' | 'hang' | 'late_true' | 'late_false'
  calls: Array<{
    kind: 'verify' | 'normalize'
    integration: string
    secrets?: string[]
    headers?: Record<string, string>
    body?: string
    normalized?: unknown
  }>
  /** Resolves when a late callback has finished its delay. */
  lateDone: Promise<void>
}
export interface PresetConnector {
  connector: InstalledConnector
  controls: PresetControls
}

export const sign = (secret: string, body: string): string => createHmac('sha256', secret).update(body).digest('base64')

/** A connector offering: `acme-cb` (callback verify, `unsigned: true`, event id field `eventId`, a normalizer), `acme-strict` (callback verify, signed only, no normalizer), `acme-data` (data hmac scheme, event id header, a normalizer) and `acme-bare` (data scheme, no normalizer). */
export function presetConnector(id = 'acme-forms'): PresetConnector {
  let lateResolve = () => {}
  const controls: PresetControls = {
    verify: 'ok',
    calls: [],
    lateDone: new Promise<void>((resolve) => {
      lateResolve = resolve
    }),
  }
  const callback =
    (integration: string) => async (input: { body: Uint8Array; headers: Headers; secrets: readonly string[] }) => {
      const text = new TextDecoder().decode(input.body)
      controls.calls.push({
        kind: 'verify',
        integration,
        secrets: [...input.secrets],
        headers: Object.fromEntries(input.headers.entries()),
        body: text,
      })
      switch (controls.verify) {
        case 'false':
          return false
        case 'throw':
          throw new Error('the provider key is secret-in-a-message')
        case 'hang':
          return new Promise<boolean>(() => {})
        case 'late_true':
        case 'late_false': {
          const answer = controls.verify === 'late_true'
          await new Promise((r) => setTimeout(r, 1300))
          lateResolve()
          return answer
        }
        default: {
          const header = input.headers.get('x-acme-sig')
          return header !== null && input.secrets.some((s) => header === sign(s, text))
        }
      }
    }
  const normalize =
    (integration: string) => (input: { body: string; json?: unknown; headers: Record<string, string> }) => {
      const j = (input.json ?? {}) as Record<string, any>
      controls.calls.push({ kind: 'normalize', integration, body: input.body, headers: input.headers })
      switch (j.mode) {
        case 'throw':
          throw new Error('the normalizer could not read it: ada@example.com')
        case 'bad_answers':
          return { answers: 'not a list' }
        case 'bad_submitter':
          return { submitter: 'ada@example.com', answers: [] }
        case 'bad_entry':
          return { answers: [{ name: 'Q', value: 42 }] }
        case 'bad_email':
          return { submitter: { email: 'not an email' }, answers: [] }
        case 'bad_form':
          return { form: 7, answers: [] }
        case 'big':
          return {
            form: 'Big form',
            submitter: { email: 'big@example.com' },
            answers: [
              { name: 'N'.repeat(300), value: 'x'.repeat(10_500) },
              { name: 'List', value: Array.from({ length: 60 }, (_, i) => `v${i}`) },
              ...Array.from({ length: 210 }, (_, i) => ({ name: `Q${i}`, value: 'a' })),
            ],
          }
        case 'no_answers':
          return { form: 'Derived form', submitter: { email: 'derived@example.com' } }
        case 'only_answers':
          return { answers: [{ name: 'Q', value: 'A' }] }
        default:
          return {
            form: j.form ?? 'Derived form',
            ...(j.email || j.phone
              ? {
                  submitter: {
                    ...(j.email ? { email: j.email } : { phone: j.phone }),
                    ...(j.name ? { name: j.name } : {}),
                  },
                }
              : {}),
            answers: j.answers ?? [{ name: 'Company', value: 'Acme' }],
          }
      }
    }
  const connector = {
    id,
    provider: { id },
    inbound: {
      'acme-cb': {
        verify: callback('acme-cb'),
        event_id: { field: 'eventId' },
        unsigned: true,
        normalize: normalize('acme-cb'),
      },
      'acme-strict': { verify: callback('acme-strict') },
      'acme-data': {
        verify: { scheme: 'hmac', signature_header: 'X-Acme-Sig', signature_encoding: 'base64' },
        event_id: { header: 'X-Acme-Id' },
        normalize: normalize('acme-data'),
      },
      'acme-bare': { verify: { scheme: 'hmac_timestamped', signature_header: 'Acme-Signature' }, unsigned: true },
    },
  } as unknown as InstalledConnector
  return { connector, controls }
}
