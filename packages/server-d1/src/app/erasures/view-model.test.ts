import { describe, expect, it } from 'vitest'
import type { ErasurePreview } from '../session/types.js'
import { buildPreviewView, confirms } from './view-model.js'

// [[CORE880]] group 3 ([[CORE875]] D12, 898.7): the typed confirmation by the server's rule.
describe('confirms', () => {
  it('equals one of the values ignoring ASCII case only, nothing trimmed', () => {
    const values = ['ada@x.test', '+15550100']
    expect(confirms('ADA@X.test', values)).toBe(true)
    expect(confirms('+15550100', values)).toBe(true)
    for (const no of ['', ' ', 'ada@x.test ', '\tada@x.test', 'ada@x', 'ada@x.test.'])
      expect(confirms(no, values), no).toBe(false)
  })
  it('folds no letter outside ASCII', () => {
    expect(confirms('Kim@x.test', ['kim@x.test'])).toBe(false)
    expect(confirms('Émile', ['émile'])).toBe(false)
  })
})

// [[CORE982]]: meetings are a type of the preview's counts.
describe('the preview of meetings', () => {
  it('names them in what is erased and what is kept', () => {
    const view = buildPreviewView({
      person: { contact_id: 'c', name: 'Ada', contacts: [], identities: [] },
      team: [],
      outside: [],
      counts: { erase: { calendar_events: 2 }, keep: { calendar_events: 1 }, cleared: {} },
      blockers: { archived_references: [], connections: [] },
      queued_ahead: { purges: 0, erasures: 0 },
    } as unknown as ErasurePreview)
    expect([view.erased, view.kept]).toEqual([['Meetings: 2'], ['Meetings: 1']])
  })
})

// [[API1097]] D28: the receipts whose bodies an erasure deletes are one clause of the "taken out" line.
describe('the preview of received webhook bodies', () => {
  const clearedLine = (cleared: Record<string, number>) => {
    const view = buildPreviewView({
      person: { contact_id: 'c', name: 'Ada', contacts: [], identities: [] },
      team: [],
      outside: [],
      counts: { erase: {}, keep: {}, cleared },
      blockers: { archived_references: [], connections: [] },
      queued_ahead: { purges: 0, erasures: 0 },
    } as unknown as ErasurePreview)
    return view.cleared
  }
  it('says 2 in the plural, 1 in the singular, and nothing for 0', () => {
    expect(clearedLine({ links: 1, receipt_bodies: 2 })).toBe(
      'Taken out of what is kept: 1 link, 2 received webhook bodies deleted',
    )
    expect(clearedLine({ receipt_bodies: 1 })).toBe('Taken out of what is kept: 1 received webhook body deleted')
    expect(clearedLine({ links: 1, receipt_bodies: 0 })).toBe('Taken out of what is kept: 1 link')
  })
})
