// CHN1066 group 5 (D7, D8): every static refusal, one case each, on what the reader found; and all problems of a folder come back together.
import { describe, expect, it } from 'vitest'
import { checkConnectors, READ_CONTRACTS, type RawConnector } from './check.js'

const VERSION = '0.9.0'
const raw = (id: string, over: Record<string, unknown> = {}): RawConnector => ({
  file: `connectors/${id}.ts`,
  stem: id,
  hasDefault: true,
  kind: 'vibase.connector',
  version: 1,
  id,
  provider: { kind: 'vibase.provider', version: 1, id: 'acme', fingerprint: 'p1' },
  channels: ['email'],
  capabilities: ['capture'],
  handlers: { connect: true, inject: true },
  workflows: [],
  ...over,
})
const handlers = (...names: string[]) => Object.fromEntries(['connect', ...names].map((n) => [n, true]))

describe('CHN1066 D7 refusals, declaration shape', () => {
  it('passes a valid connector', () => {
    expect(checkConnectors([raw('acme-mail')], VERSION)).toEqual([])
  })
  const CASES: [string, RawConnector, RegExp[]][] = [
    ['no default export', raw('a', { hasDefault: false }), [/no default export/]],
    [
      'a default export that is not a connector declaration',
      raw('a', { kind: 'vibase.automation' }),
      [/not a defineConnector declaration/],
    ],
    [
      'a provider that is not a provider declaration',
      raw('a', { provider: { id: 'acme' } }),
      [/provider is not a defineProvider declaration/],
    ],
    ['a channel outside core vocabulary', raw('a', { channels: ['form'] }), [/channel "form"/, /email/]],
    ['no channels', raw('a', { channels: [] }), [/at least one channel/]],
    [
      'a capability outside the list',
      raw('a', { capabilities: ['capture', 'teleport'] }),
      [/capability "teleport"/, /capture, send, bulk_send, delivery_events/],
    ],
    ['no capabilities', raw('a', { capabilities: [] }), [/at least one capability/]],
    [
      'send without a send handler',
      raw('a', { capabilities: ['send'], handlers: handlers() }),
      [/capability send needs a send handler/],
    ],
    [
      'bulk_send without a send handler',
      raw('a', { capabilities: ['bulk_send'], handlers: handlers() }),
      [/capability bulk_send needs a send handler/],
    ],
    [
      'capture with neither inject nor handle',
      raw('a', { capabilities: ['capture'], handlers: handlers() }),
      [/capture needs an inject or a handle handler/],
    ],
    ['no connect handler', raw('a', { handlers: { inject: true } }), [/needs a connect handler/]],
  ]
  it.each(CASES)('%s', (_name, c, says) => {
    const problems = checkConnectors([c], VERSION)
    expect(problems.length).toBeGreaterThan(0)
    for (const re of says) expect(problems.join('\n')).toMatch(re)
    expect(problems.every((p) => p.includes(c.file))).toBe(true)
  })
  it('capture with only a handle handler, and send with a send handler, pass', () => {
    expect(checkConnectors([raw('a', { handlers: handlers('handle') })], VERSION)).toEqual([])
    expect(
      checkConnectors([raw('a', { capabilities: ['send', 'bulk_send'], handlers: handlers('send') })], VERSION),
    ).toEqual([])
  })
})

describe('CHN1101 group 6 (D6): the calendar handler', () => {
  it('injectCalendarEvent on a connector without the calendar channel is refused, naming the channel', () => {
    const problems = checkConnectors(
      [raw('a', { channels: ['email'], handlers: handlers('inject', 'injectCalendarEvent') })],
      VERSION,
    )
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/injectCalendarEvent/)
    expect(problems[0]).toMatch(/calendar channel/)
    expect(problems[0]).toContain('connectors/a.ts')
  })
  it('capture with only injectCalendarEvent (no inject, no handle) passes on a connector carrying calendar', () => {
    expect(
      checkConnectors([raw('a', { channels: ['calendar'], handlers: handlers('injectCalendarEvent') })], VERSION),
    ).toEqual([])
    expect(
      checkConnectors(
        [raw('a', { channels: ['email', 'calendar'], handlers: handlers('injectCalendarEvent') })],
        VERSION,
      ),
    ).toEqual([])
  })
  it('capture with neither inject, handle nor injectCalendarEvent is still refused', () => {
    const problems = checkConnectors([raw('a', { channels: ['email', 'calendar'], handlers: handlers() })], VERSION)
    expect(problems.join('\n')).toMatch(/capture needs an inject or a handle handler/)
  })
  it('calendar is a channel connectors carry', () => {
    expect(checkConnectors([raw('a', { channels: ['calendar'] })], VERSION)).toEqual([])
    expect(checkConnectors([raw('a', { channels: ['form'] })], VERSION).join('\n')).toMatch(/email, calendar/)
  })
})

describe('CHN1066 D7 refusals, malformed fields', () => {
  it.each([
    ['receives that is a string', 'x'],
    ['a where that is not an object of string lists', { where: { platform: 'tiktok' } }],
  ])('%s', (_n, receives) => {
    expect(checkConnectors([raw('a', { receives })], VERSION).join('\n')).toMatch(/its receives must be/)
  })
  it('a provider id that breaks the pattern', () => {
    const p = checkConnectors(
      [raw('a', { provider: { kind: 'vibase.provider', version: 1, id: 'Bad_Id', fingerprint: 'p' } })],
      VERSION,
    )
    expect(p.join('\n')).toMatch(/its provider id "Bad_Id" does not match/)
  })
  it('a workflows entry that is not a class', () => {
    expect(checkConnectors([raw('a', { workflows: [null] })], VERSION).join('\n')).toMatch(/workflows must be classes/)
  })
})

describe('CHN1066 D7 refusals, ids and names', () => {
  it('an id that is not the file name', () => {
    const p = checkConnectors([raw('a', { id: 'b' })], VERSION)
    expect(p.join('\n')).toMatch(/connectors\/a\.ts.*id "b".*"a"/)
  })
  it.each(['Bad', '1x', 'a_b', 'a'.repeat(33)])('an id that breaks the pattern: %s', (id) => {
    const p = checkConnectors([raw(id)], VERSION)
    expect(p.join('\n')).toMatch(/id "/)
    expect(p.join('\n')).toMatch(/\^\[a-z\]\[a-z0-9-\]\{0,31\}\$/)
  })
  it('two connectors with one id name both files', () => {
    const p = checkConnectors([raw('a'), raw('b', { id: 'a' })], VERSION).join('\n')
    expect(p).toMatch(/connectors\/a\.ts/)
    expect(p).toMatch(/connectors\/b\.ts/)
    expect(p).toMatch(/both declare the id "a"/)
  })
  it('two different provider declarations with one provider id name both files', () => {
    const p = checkConnectors(
      [raw('a'), raw('b', { provider: { kind: 'vibase.provider', version: 1, id: 'acme', fingerprint: 'p2' } })],
      VERSION,
    ).join('\n')
    expect(p).toMatch(/provider "acme"/)
    expect(p).toMatch(/connectors\/a\.ts.*connectors\/b\.ts/)
  })
  it('the same provider declaration in two connectors is fine', () => {
    expect(checkConnectors([raw('a'), raw('b', { receives: undefined })], VERSION)).toEqual([])
  })
  it.each(['google', 'gmail', 'form'])('a connector id that is the built-in name %s', (id) => {
    expect(checkConnectors([raw(id)], VERSION).join('\n')).toMatch(new RegExp(`id "${id}" is a built-in name`))
  })
  it.each(['google', 'gmail', 'form'])('a provider id that is the built-in name %s', (id) => {
    const p = checkConnectors(
      [raw('a', { provider: { kind: 'vibase.provider', version: 1, id, fingerprint: 'p' } })],
      VERSION,
    ).join('\n')
    expect(p).toMatch(new RegExp(`provider id "${id}" is a built-in name`))
  })
})

describe('CHN1066 D7 and D8 refusals, claims', () => {
  const zernio = (id: string, where?: Record<string, string[]>) =>
    raw(id, {
      provider: { kind: 'vibase.provider', version: 1, id: 'zernio', fingerprint: 'z' },
      receives: where ? { where } : {},
    })
  it("the spec's example: dms and tiktok pass", () => {
    expect(
      checkConnectors(
        [
          zernio('zernio-dms', { platform: ['whatsapp', 'instagram'] }),
          zernio('zernio-tiktok', { platform: ['tiktok'] }),
        ],
        VERSION,
      ),
    ).toEqual([])
  })
  it('a bare zernio beside either is refused, naming both and the fix', () => {
    const p = checkConnectors([zernio('zernio'), zernio('zernio-tiktok', { platform: ['tiktok'] })], VERSION).join('\n')
    expect(p).toMatch(/connectors\/zernio\.ts/)
    expect(p).toMatch(/connectors\/zernio-tiktok\.ts/)
    expect(p).toMatch(/receive the same events/)
    expect(p).toMatch(/disjoint/)
  })
  it('each intersecting pair is refused', () => {
    const p = checkConnectors([zernio('a'), zernio('b'), zernio('c')], VERSION)
    expect(p.filter((l) => /receive the same events/.test(l))).toHaveLength(3)
  })
  it('connectors of two providers are never compared', () => {
    const other = raw('other', {
      provider: { kind: 'vibase.provider', version: 1, id: 'other', fingerprint: 'o' },
      receives: {},
    })
    expect(checkConnectors([zernio('a'), other], VERSION)).toEqual([])
  })
  it('a connector with no receives claims nothing', () => {
    expect(
      checkConnectors(
        [zernio('a'), raw('b', { provider: { kind: 'vibase.provider', version: 1, id: 'zernio', fingerprint: 'z' } })],
        VERSION,
      ),
    ).toEqual([])
  })
})

describe('CHN1066 D7 refusals, Workflow class names', () => {
  it('a class name another connector also exports', () => {
    const p = checkConnectors(
      [raw('a', { workflows: ['SyncWorkflow'] }), raw('b', { workflows: ['SyncWorkflow'] })],
      VERSION,
    ).join('\n')
    expect(p).toMatch(/Workflow class SyncWorkflow/)
    expect(p).toMatch(/connectors\/a\.ts.*connectors\/b\.ts/)
  })
  it.each(['GmailSyncWorkflow', 'JobWorkflow'])('core class %s', (name) => {
    expect(checkConnectors([raw('a', { workflows: [name] })], VERSION).join('\n')).toMatch(
      new RegExp(`Workflow class ${name} is core's`),
    )
  })
  it('distinct names pass', () => {
    expect(
      checkConnectors([raw('a', { workflows: ['AWorkflow'] }), raw('b', { workflows: ['BWorkflow'] })], VERSION),
    ).toEqual([])
  })
})

describe('CHN1066 D7 every problem of the folder is reported together', () => {
  it('two broken connectors give both problems, not the first only', () => {
    const p = checkConnectors([raw('a', { channels: ['form'] }), raw('b', { capabilities: ['teleport'] })], VERSION)
    expect(p.some((l) => l.includes('connectors/a.ts'))).toBe(true)
    expect(p.some((l) => l.includes('connectors/b.ts'))).toBe(true)
  })
  it('one connector with two problems gives both', () => {
    const p = checkConnectors([raw('a', { channels: ['form'], capabilities: ['teleport'] })], VERSION)
    expect(p.length).toBeGreaterThanOrEqual(2)
  })
})

// API1099 group 1 (D33's deploy half; 1099.3): a connector may contribute presets only. The matrix over what the reader reports, every refusal naming its file, and every problem of the folder returned together.
describe('API1099 D33 the deploy check, presets only', () => {
  const inbound = (...names: string[]) => names.map((name) => ({ name, verify: 'callback' as const }))
  const presetOnly = (id: string, names: string[] = [id], over: Record<string, unknown> = {}): RawConnector =>
    raw(id, { channels: undefined, capabilities: undefined, handlers: {}, inbound: inbound(...names), ...over })
  const both = (id: string, names: string[]): RawConnector => raw(id, { inbound: inbound(...names) })

  it('a connector that only contributes presets is accepted', () => {
    expect(checkConnectors([presetOnly('tally')], VERSION)).toEqual([])
  })
  it('a connectable connector with presets beside a preset-only one, with distinct names, is accepted', () => {
    expect(checkConnectors([both('acme-mail', ['acme-forms']), presetOnly('tally')], VERSION)).toEqual([])
  })
  it('a connector with a connect handler and no inbound is still accepted (the existing declaration)', () => {
    expect(checkConnectors([raw('a', { inbound: undefined })], VERSION)).toEqual([])
  })

  const REFUSED: [string, RawConnector, RegExp[]][] = [
    [
      'neither connect nor inbound',
      presetOnly('a', [], { inbound: undefined }),
      [/declares neither a connect handler nor any inbound integration/],
    ],
    [
      'an empty inbound map and no connect',
      presetOnly('a', []),
      [/declares neither a connect handler nor any inbound integration/, /empty/],
    ],
    [
      'a connect handler without channels',
      raw('a', { channels: undefined, inbound: inbound('x') }),
      [/at least one channel/],
    ],
    [
      'a connect handler without capabilities',
      raw('a', { capabilities: undefined, inbound: inbound('x') }),
      [/at least one capability/],
    ],
    [
      'channels and capabilities without connect, beside presets',
      presetOnly('a', ['a'], { channels: ['email'], capabilities: ['capture'] }),
      [/needs a connect handler/],
    ],
    [
      'an inbound key outside the integration name pattern',
      presetOnly('a', ['Bad_Name']),
      [/inbound key "Bad_Name"/, /\^\[a-z\]\[a-z0-9-\]\{0,39\}\$/],
    ],
    ['an inbound that is not an object', presetOnly('a', [], { inbound: false }), [/its inbound must be an object/]],
  ]
  it.each(REFUSED)('%s is refused naming the file', (_n, c, says) => {
    const problems = checkConnectors([c], VERSION)
    expect(problems.length).toBeGreaterThan(0)
    for (const re of says) expect(problems.join('\n')).toMatch(re)
    expect(problems.every((p) => p.includes(c.file))).toBe(true)
  })

  it('two files offering one integration name are refused naming both files and the name', () => {
    const p = checkConnectors([presetOnly('a', ['tally']), both('b', ['tally'])], VERSION)
    expect(p).toHaveLength(1)
    expect(p[0]).toMatch(/connectors\/a\.ts and connectors\/b\.ts/)
    expect(p[0]).toMatch(/integration "tally"/)
  })
  it('three files with one name are refused pair by pair', () => {
    const p = checkConnectors([presetOnly('a', ['x']), presetOnly('b', ['x']), presetOnly('c', ['x'])], VERSION)
    expect(p.filter((l) => /integration "x"/.test(l))).toHaveLength(3)
  })
  it('every refusal of the folder is returned, not the first only', () => {
    const p = checkConnectors(
      [
        presetOnly('a', []),
        presetOnly('b', ['Bad_Name']),
        presetOnly('c', ['dup']),
        presetOnly('d', ['dup']),
        raw('e', { channels: [] }),
      ],
      VERSION,
    ).join('\n')
    for (const re of [
      /connectors\/a\.ts.*neither/,
      /connectors\/b\.ts.*Bad_Name/,
      /connectors\/c\.ts and connectors\/d\.ts/,
      /connectors\/e\.ts.*at least one channel/,
    ])
      expect(p).toMatch(re)
  })
})

// CHN1117 D5: the contracts this server reads are named in one place; a declaration outside them is refused with the file, the contract it declares, the contracts read and the way out.
describe('CHN1117 D5 the contract refusal', () => {
  const provider = (version: unknown) => ({ kind: 'vibase.provider', version, id: 'acme', fingerprint: 'p1' })
  it('names the contracts this server reads in one list', () => {
    expect(READ_CONTRACTS).toContain(1)
  })
  it('accepts contract 1', () => {
    expect(checkConnectors([raw('a')], VERSION)).toEqual([])
  })
  it('refuses a newer contract: the file, the declared contract, the contracts read, and upgrade vibase-server', () => {
    const [m, ...rest] = checkConnectors([raw('a', { version: 2 })], VERSION)
    expect(rest).toEqual([])
    expect(m).toMatch(/^connectors\/a\.ts:/)
    expect(m).toMatch(/contract 2/)
    expect(m).toMatch(/reads contract 1\b/)
    expect(m).toMatch(/upgrade vibase-server/)
    expect(m).not.toMatch(/install a version of/)
  })
  it('refuses an older contract: the way out is a version of the connector written for a contract this server reads', () => {
    const [m, ...rest] = checkConnectors([raw('a', { version: 0 })], VERSION)
    expect(rest).toEqual([])
    expect(m).toMatch(/^connectors\/a\.ts:/)
    expect(m).toMatch(/contract 0/)
    expect(m).toMatch(/reads contract 1\b/)
    expect(m).toMatch(/install a version of this connector written for contract 1/)
    expect(m).not.toMatch(/upgrade vibase-server/)
  })
  it('refuses a provider declaration of another contract the same way', () => {
    const [m] = checkConnectors([raw('a', { provider: provider(2) })], VERSION)
    expect(m).toMatch(/^connectors\/a\.ts:/)
    expect(m).toMatch(/provider/)
    expect(m).toMatch(/contract 2/)
    expect(m).toMatch(/upgrade vibase-server/)
  })
  // The extent: all three paths read the one list. Widening it to [1, 2] (the mutation, as a parameter) turns each refusal into an acceptance.
  it('widening the list accepts contract 2 on the connector, the provider and the duplicate filter', () => {
    expect(checkConnectors([raw('a', { version: 2 })], VERSION)).not.toEqual([])
    expect(checkConnectors([raw('a', { version: 2 })], VERSION, [1, 2])).toEqual([])
    expect(checkConnectors([raw('a', { provider: provider(2) })], VERSION)).not.toEqual([])
    expect(checkConnectors([raw('a', { provider: provider(2) })], VERSION, [1, 2])).toEqual([])
    const twins = [raw('a', { version: 2 }), { ...raw('a', { version: 2 }), file: 'connectors/a/index.ts' }]
    expect(checkConnectors(twins, VERSION).join('\n')).not.toMatch(/both declare the id/)
    expect(checkConnectors(twins, VERSION, [1, 2]).join('\n')).toMatch(/both declare the id "a"/)
  })
})

// CHN211 group 1 (D3): a connectable connector declares connect, or authorize with complete; the reader refuses the halves alone and a connectable connector with neither, naming the file.
describe('CHN211 D3 refusals, the OAuth form', () => {
  const oauth = (over: Record<string, unknown> = {}) =>
    raw('a', { handlers: { authorize: true, complete: true, inject: true }, ...over })
  it('passes a connector with authorize and complete and no connect', () => {
    expect(checkConnectors([oauth()], VERSION)).toEqual([])
  })
  const CASES: [string, RawConnector, RegExp[]][] = [
    [
      'authorize without complete',
      oauth({ handlers: { authorize: true, inject: true } }),
      [/authorize needs a complete handler/],
    ],
    [
      'complete without authorize',
      oauth({ handlers: { complete: true, inject: true } }),
      [/complete needs an authorize handler/],
    ],
    [
      'neither connect nor authorize on a connectable connector',
      oauth({ handlers: { inject: true } }),
      [/needs a connect handler or an authorize and a complete handler/],
    ],
    ['authorize and complete, with no channels', oauth({ channels: [] }), [/at least one channel/]],
  ]
  it.each(CASES)('%s is refused naming the file', (_name, c, says) => {
    const problems = checkConnectors([c], VERSION)
    expect(problems.length).toBeGreaterThan(0)
    for (const re of says) expect(problems.join('\n')).toMatch(re)
    expect(problems.every((p) => p.includes(c.file))).toBe(true)
  })
  it('a capture connector with authorize and complete still needs an inject or a handle handler', () => {
    const problems = checkConnectors([oauth({ handlers: { authorize: true, complete: true } })], VERSION)
    expect(problems.join('\n')).toMatch(/capture needs an inject or a handle handler/)
  })
})
