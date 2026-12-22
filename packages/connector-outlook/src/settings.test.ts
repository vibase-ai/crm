import { describe, expect, it } from 'vitest'
import outlook from './index.js'
import { microsoftSettings, tenantOf } from './settings.js'

// [[CHN1131]] group 4 ([[CHN211]] D12): the `microsoft` settings and their checks. Every refusal names the setting and never the value.
const GUID = '11112222-bbbb-3333-cccc-4444dddd5555'
const def = (name: string) => microsoftSettings.find((s) => s.name === name)!

describe('CHN1131 group 4: the microsoft settings', () => {
  it('declares client_id (required), client_secret (secret, required) and tenant (optional) on provider microsoft', () => {
    expect(outlook.provider.id).toBe('microsoft')
    expect(outlook.provider.settings).toEqual(microsoftSettings)
    expect(microsoftSettings.map((s) => [s.name, s.secret === true, s.required === true])).toEqual([
      ['client_id', false, true],
      ['client_secret', true, true],
      ['tenant', false, false],
    ])
  })

  it('client_id: a GUID is accepted, anything else is refused by name', () => {
    expect(def('client_id').check?.(GUID)).toBeUndefined()
    expect(def('client_id').check?.(GUID.toUpperCase())).toBeUndefined()
    for (const bad of ['abc', `${GUID}0`, GUID.replaceAll('-', ''), 'common', ' '])
      expect(def('client_id').check?.(bad), bad).toMatch(/^client_id/)
  })

  it('tenant: common, organizations, consumers, a GUID and a domain name are accepted', () => {
    for (const ok of ['common', 'organizations', 'consumers', GUID, 'contoso.com', 'Contoso.onmicrosoft.com'])
      expect(def('tenant').check?.(ok), ok).toBeUndefined()
  })

  it('tenant: a value with a slash or a space, and other words, are refused by name', () => {
    for (const bad of ['a/b', 'common/', 'two words', 'contoso', '../x', 'a?b', 'a#b', 'Common', ''])
      expect(def('tenant').check?.(bad), bad).toMatch(/^tenant/)
  })

  it('no refusal text holds the value', () => {
    for (const [name, value] of [
      ['client_id', 'hunter2-not-a-guid'],
      ['tenant', 'my/secret tenant'],
    ] as const)
      expect(def(name).check?.(value)).not.toContain(value)
  })

  it('tenantOf defaults to common and reads the stored tenant', () => {
    expect(tenantOf({ client_id: GUID })).toBe('common')
    expect(tenantOf({ tenant: 'contoso.com' })).toBe('contoso.com')
    expect(tenantOf({ tenant: '' })).toBe('common')
  })
})
