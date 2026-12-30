import { readFileSync } from 'node:fs'
import {
  CAPABILITIES,
  CONNECTOR_CHANNELS as KIT_CHANNELS,
  STATUS_REASON_PATTERN as KIT_REASON,
} from '@vibase/connector'
import { describe, expect, it } from 'vitest'
import {
  CHANNELS,
  CONNECTION_PROVIDERS,
  CONNECTOR_CAPABILITIES,
  CONNECTOR_CHANNELS,
  RESERVED_PROVIDER_NAMES,
  STATUS_REASON_PATTERN,
} from './vocabularies.js'

// CHN1066 group 6 (1066.37): what the connectors reader checks names against.
describe('CHN1066 connector vocabularies', () => {
  it('the connector channels are email, calendar and whatsapp: email and whatsapp are core message channels, calendar is not, and form is not a connector channel', () => {
    expect([...CONNECTOR_CHANNELS]).toEqual(['email', 'calendar', 'whatsapp'])
    expect(CHANNELS as readonly string[]).toContain('email')
    expect(CHANNELS as readonly string[]).toContain('whatsapp')
    expect(CHANNELS as readonly string[]).not.toContain('calendar')
    expect(CONNECTOR_CHANNELS as readonly string[]).not.toContain('form')
  })
  it("the kit's channel list is the same list at runtime", () => {
    expect([...KIT_CHANNELS]).toEqual([...CONNECTOR_CHANNELS])
  })
  it("every CONNECTION_PROVIDERS entry, gmail and core's form channel are reserved", () => {
    for (const p of CONNECTION_PROVIDERS) expect(RESERVED_PROVIDER_NAMES as readonly string[]).toContain(p)
    expect([...RESERVED_PROVIDER_NAMES].sort()).toEqual(['form', 'gmail', 'google'])
  })
  it('the kit names four capabilities', () => {
    expect([...CAPABILITIES]).toEqual(['capture', 'send', 'bulk_send', 'delivery_events'])
  })
  it("core's capability list is the kit's", () => {
    expect([...CONNECTOR_CAPABILITIES]).toEqual([...CAPABILITIES])
  })
  it("CHN1150 group 2 (D3): core's status-reason pattern is the kit's, and the two define it once each", () => {
    expect(STATUS_REASON_PATTERN.source).toBe(KIT_REASON.source)
    expect(STATUS_REASON_PATTERN.flags).toBe(KIT_REASON.flags)
    expect(STATUS_REASON_PATTERN.test('zernio_key_rejected')).toBe(true)
    expect(STATUS_REASON_PATTERN.test('Zernio')).toBe(false)
    for (const file of [
      './vocabularies.ts',
      './connectors/host.ts',
      '../../connector/src/types.ts',
      '../../connector/src/fake-host.ts',
    ]) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      const spellings = source.match(/\[a-z\]\[a-z0-9_\]\{0,63\}/g) ?? []
      expect(spellings.length, file).toBe(file === './vocabularies.ts' || file.endsWith('types.ts') ? 1 : 0)
    }
  })
  it("vocabularies.ts spells the built-in provider 'google' once", () => {
    const source = readFileSync(new URL('./vocabularies.ts', import.meta.url), 'utf8')
    expect(source.match(/'google'/g)).toHaveLength(1)
  })
})
