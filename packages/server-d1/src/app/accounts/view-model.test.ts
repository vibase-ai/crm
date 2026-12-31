import { describe, expect, it } from 'vitest'
import {
  buildAccountsView,
  relativeTime,
  rowActions,
  statusOf,
  type ConnectionLike,
  type ConnectorAbilities,
} from './view-model.js'

// [[UI467]] group 1 (D2, D10, D12, P1, P3): the view model decides rows by scope, ownership and status.
const NOW = new Date('2026-11-18T12:00:00.000Z')
const ME = 'user-me'
const OTHER = 'user-other'
const conn = (id: string, over: Partial<ConnectionLike> = {}): ConnectionLike => ({
  id,
  provider: 'google',
  account_id: `sub-${id}`,
  created_at: '2026-11-01T10:00:00.000Z',
  disconnected_at: null,
  owner_id: ME,
  identity_id: `i-${id}`,
  status: 'active',
  last_synced_at: null,
  last_error_code: null,
  ...over,
})
const view = (
  connections: ConnectionLike[],
  over: { scopes?: string[]; addresses?: Record<string, string | null>; connectors?: ConnectorAbilities } = {},
) =>
  buildAccountsView({
    scopes: over.scopes ?? ['connections:read', 'connections:write'],
    userId: ME,
    workspaceRole: 'member',
    connections,
    purges: [],
    addresses: over.addresses ?? {},
    now: NOW,
    ...(over.connectors ? { connectors: over.connectors } : {}),
  })

describe('relativeTime (wording pinned)', () => {
  it.each([
    ['2026-11-18T11:59:30.000Z', 'just now'],
    ['2026-11-18T12:30:00.000Z', 'just now'], // a clock a little ahead is not "in the future"
    ['2026-11-18T11:59:00.000Z', '1 minute ago'],
    ['2026-11-18T11:15:00.000Z', '45 minutes ago'],
    ['2026-11-18T11:00:00.000Z', '1 hour ago'],
    ['2026-11-18T01:00:00.000Z', '11 hours ago'],
    ['2026-11-17T12:00:00.000Z', '1 day ago'],
    ['2026-11-04T12:00:00.000Z', '14 days ago'],
    ['2026-09-01T08:00:00.000Z', 'on 2026-09-01'],
    ['not a date', 'on not a date'],
  ])('%s -> %s', (iso, text) => {
    expect(relativeTime(iso, NOW)).toBe(text)
  })
})

describe('split, order and title', () => {
  it('splits by owner_id, orders each section by address (not by the list order), and titles rows by address', () => {
    const v = view(
      [conn('c1'), conn('c2', { owner_id: OTHER }), conn('c3'), conn('c4', { owner_id: OTHER }), conn('c5')],
      {
        addresses: {
          c1: 'zed@x.test',
          c2: 'yan@x.test',
          c3: 'amy@x.test',
          c4: 'bob@x.test',
          c5: 'mia@x.test',
        },
      },
    )
    expect(v.yours.map((r) => r.title)).toEqual(['amy@x.test', 'mia@x.test', 'zed@x.test'])
    expect(v.others.map((r) => r.title)).toEqual(['bob@x.test', 'yan@x.test'])
    expect(v.yours.map((r) => r.id)).toEqual(['c3', 'c5', 'c1'])
  })

  it('a row whose address read failed (null or missing) is titled "Gmail account"', () => {
    const v = view([conn('c1'), conn('c2')], { addresses: { c1: null } })
    expect(v.yours.map((r) => r.title)).toEqual(['Gmail account', 'Gmail account'])
  })

  it('a connector row with no address is titled "<label> account" (UI1165 D7)', () => {
    const v = view([conn('c1', { provider: 'microsoft', connector: 'outlook' })])
    expect(v.yours[0]!.title).toBe('Outlook account')
    expect(JSON.stringify(v)).not.toMatch(/Connector |Provider |Connected account/)
  })

  it('Other members’ accounts is empty when nobody else owns one, and says "Another member\'s mailbox" in the meta otherwise, never an owner', () => {
    expect(view([conn('c1')]).others).toEqual([])
    const v = view([conn('c2', { owner_id: OTHER })], { addresses: { c2: 'b@x.test' } })
    expect(v.others[0]!.meta.slice(0, 2)).toEqual(["Another member's mailbox", 'Gmail'])
    expect(JSON.stringify(v)).not.toContain(OTHER)
    expect(v.yours).toEqual([])
  })
})

describe('meta, status and actions', () => {
  it('meta: Not synced yet, Last synced <relative>, and the sync error (known sentence plus code; unknown code with the fallback)', () => {
    const v = view([
      conn('a'),
      conn('b', { last_synced_at: '2026-11-18T09:00:00.000Z' }),
      conn('c', { status: 'reauth_required', last_error_code: 'invalid_grant' }),
      conn('d', { status: 'suspended', last_error_code: 'owner_not_admitted' }),
      conn('e', { last_error_code: 'rate_limited' }),
    ])
    // The channel's own line ("Gmail", UI1165 D7) comes first; the sync lines follow.
    const metaOf = (id: string) => [...v.yours, ...v.others].find((r) => r.id === id)!.meta.filter((l) => l !== 'Gmail')
    expect(metaOf('a')).toEqual(['Not synced yet'])
    expect(metaOf('b')).toEqual(['Last synced 3 hours ago'])
    expect(metaOf('c')).toEqual([
      'Not synced yet',
      'Google no longer accepts this connection. Reconnect to resume syncing. (invalid_grant)',
    ])
    expect(metaOf('d')[1]).toBe(
      'The person who connected this mailbox is no longer a member of this workspace. (owner_not_admitted)',
    )
    expect(metaOf('e')).toEqual(['Not synced yet', 'Last sync failed. (rate_limited)'])
  })

  it.each([
    ['active', 'Connected', 'neutral'],
    ['reauth_required', 'Needs reconnect', 'warning'],
    ['suspended', 'Suspended', 'warning'],
  ])('status %s reads "%s" with tone %s', (status, text, tone) => {
    expect(view([conn('a', { status })]).yours[0]!.status).toEqual({ text, tone })
  })

  // The matrix: scopes x ownership x status ([[UI468]] group 1, P4: Settings on every row, Disconnect on every row with write, Sync now on active rows with write, Reconnect unchanged).
  const matrix: [string, string[], 'yours' | 'others', string, string[]][] = []
  for (const [label, scopes] of [
    ['read+write', ['connections:read', 'connections:write']],
    ['read only', ['connections:read']],
  ] as const)
    for (const who of ['yours', 'others'] as const)
      for (const status of ['active', 'reauth_required', 'suspended'])
        matrix.push([
          label,
          [...scopes],
          who,
          status,
          label === 'read+write'
            ? [
                'settings',
                ...(status === 'active' ? ['sync'] : []),
                ...(who === 'yours' && status !== 'active' ? ['reconnect'] : []),
                'disconnect',
              ]
            : ['settings'],
        ])
  it.each(matrix)('actions: %s, %s row, status %s -> %j', (_label, scopes, who, status, actions) => {
    const v = view([conn('a', { status, owner_id: who === 'yours' ? ME : OTHER })], { scopes })
    expect(v[who][0]!.actions).toEqual(actions)
  })
})

describe('access (D12) and the empty state (D2)', () => {
  it('without connections:read there is no access and no rows, and canConnect is false even with write', () => {
    const v = view([conn('a')], { scopes: ['connections:write'] })
    expect(v).toMatchObject({ access: false, canConnect: false, yours: [], others: [] })
  })
  it('connections:read gives access; canConnect needs connections:write', () => {
    expect(view([], { scopes: ['connections:read'] })).toMatchObject({ access: true, canConnect: false })
    expect(view([])).toMatchObject({ access: true, canConnect: true, yours: [], others: [] })
  })
})

// [[UI832]] ([[UI827]] D7): the sync meta by `syncing` x `last_synced_at`.
describe('Syncing… on the row (UI827 D7)', () => {
  const SYNCED = '2026-11-18T09:00:00.000Z'
  const table: [boolean, string | null, string[]][] = [
    [false, null, ['Not synced yet']],
    [false, SYNCED, ['Last synced 3 hours ago']],
    [true, null, ['Syncing…']],
    [true, SYNCED, ['Syncing…', 'Last synced 3 hours ago']],
  ]
  it.each(table)('own row: syncing %s, last_synced_at %s -> %j', (syncing, last_synced_at, lines) => {
    expect(view([conn('a', { syncing, last_synced_at })]).yours[0]!.meta).toEqual(['Gmail', ...lines])
  })
  it.each(table)("another member's row: syncing %s, last_synced_at %s -> %j", (syncing, last_synced_at, lines) => {
    expect(view([conn('a', { syncing, last_synced_at, owner_id: OTHER })]).others[0]!.meta).toEqual([
      "Another member's mailbox",
      'Gmail',
      ...lines,
    ])
  })

  it.each([
    [null, ['Syncing…']],
    [SYNCED, ['Syncing…', 'Last synced 3 hours ago']],
  ])('the sync error line stays last (last_synced_at %s)', (last_synced_at, lines) => {
    const v = view([conn('a', { syncing: true, last_synced_at, last_error_code: 'rate_limited' })])
    expect(v.yours[0]!.meta).toEqual(['Gmail', ...lines, 'Last sync failed. (rate_limited)'])
  })

  it.each([null, SYNCED])('a record with no syncing key reads like syncing: false (last_synced_at %s)', (at) => {
    const without = conn('a', { last_synced_at: at })
    expect('syncing' in without).toBe(false)
    const expected = ['Gmail', at ? 'Last synced 3 hours ago' : 'Not synced yet']
    expect(view([without]).yours[0]!.meta).toEqual(expected)
    expect(view([{ ...without, syncing: false }]).yours[0]!.meta).toEqual(expected)
  })

  it('the ellipsis is the one character U+2026, not three dots', () => {
    const line = view([conn('a', { syncing: true })]).yours[0]!.meta[1]!
    expect([...line].map((c) => c.codePointAt(0))).toEqual([...[...'Syncing'].map((c) => c.codePointAt(0)), 0x2026])
  })
})

// [[UI832]] ([[UI827]] D8): `syncing` changes no action.
describe('Sync now is kept on a syncing row (UI827 D8)', () => {
  const RW = ['connections:read', 'connections:write']
  it.each([
    ['yours', ME, RW, ['settings', 'sync', 'disconnect']],
    ['others', OTHER, RW, ['settings', 'sync', 'disconnect']],
    ['yours', ME, ['connections:read'], ['settings']],
    ['others', OTHER, ['connections:read'], ['settings']],
  ] as const)('%s row (owner %s, scopes %j) -> %j, syncing or not', (side, owner_id, scopes, actions) => {
    const of = (syncing: boolean) => view([conn('a', { owner_id, syncing })], { scopes: [...scopes] })[side][0]!.actions
    expect(of(true)).toEqual(actions)
    expect(of(true)).toEqual(of(false))
  })
})

// [[CHN1152]] group 8 (D10): a connector connection's row carries Gmail's sync line from `connections.list`, never "Syncing…", with words for the codes the Zernio connector records or gives `host.setStatus`.
describe('CHN1152: a connector row’s sync line (D10)', () => {
  const dm = (id: string, over: Partial<ConnectionLike> = {}) =>
    conn(id, { provider: 'zernio', connector: 'zernio-dms', ...over })
  const metaOf = (c: ConnectionLike, owner = true) => (owner ? view([c]).yours : view([c]).others)[0]!.meta
  const SYNCED = '2026-11-18T09:00:00.000Z'

  it('Not synced yet with no sync, Last synced <time> after one, after its channel label (UI1165 D7), with no Connector or Provider line', () => {
    expect(metaOf(dm('a'))).toEqual(['WhatsApp (Zernio)', 'Not synced yet'])
    expect(metaOf(dm('b', { last_synced_at: SYNCED }))).toEqual(['WhatsApp (Zernio)', 'Last synced 3 hours ago'])
    expect(metaOf(dm('c', { owner_id: OTHER }), false)).toEqual([
      "Another member's mailbox",
      'WhatsApp (Zernio)',
      'Not synced yet',
    ])
  })

  it.each([
    ['zernio_key_rejected', 'Zernio no longer accepts this workspace’s API key.'],
    ['zernio_account_needs_reconnection', 'This number needs reconnecting in Zernio.'],
    ['zernio_account_not_found', 'Zernio has no record of this number.'],
    ['zernio_unreachable', 'Zernio is not answering. Vibase tries again.'],
    ['zernio_history_incomplete', 'The history import stopped after 7 days. Older messages may be missing.'],
  ])('%s reads in words, with the code after it', (code, words) => {
    expect(metaOf(dm('a', { last_error_code: code, last_synced_at: SYNCED }))).toEqual([
      'WhatsApp (Zernio)',
      'Last synced 3 hours ago',
      `${words} (${code})`,
    ])
  })

  it('an unknown code reads Last sync failed. (<code>), whoever carries the row (CHN1178 D11: one table)', () => {
    expect(metaOf(dm('a', { last_error_code: 'rate_limited' })).at(-1)).toBe('Last sync failed. (rate_limited)')
    expect(view([conn('g', { last_error_code: 'rate_limited' })]).yours[0]!.meta.at(-1)).toBe(
      'Last sync failed. (rate_limited)',
    )
  })

  it.each([
    ['microsoft_grant_invalid', 'Microsoft no longer accepts this connection. Reconnect to resume syncing.'],
    ['microsoft_consent_revoked', 'Mail access was withdrawn in Microsoft. Reconnect to resume syncing.'],
    ['invalid_grant', 'Google no longer accepts this connection. Reconnect to resume syncing.'],
  ])('%s reads in words on a connector row too (CHN1178 D11)', (code, words) => {
    expect(metaOf(dm('a', { last_error_code: code })).at(-1)).toBe(`${words} (${code})`)
  })

  it('reads Syncing… for a connector row as a Gmail row does (CHN1178 D6, D1)', () => {
    expect(metaOf(dm('a', { syncing: true }))).toEqual(['WhatsApp (Zernio)', 'Syncing…'])
    expect(metaOf(dm('a', { syncing: true, last_synced_at: SYNCED }))).toEqual([
      'WhatsApp (Zernio)',
      'Syncing…',
      'Last synced 3 hours ago',
    ])
  })

  it('a Gmail row beside it is unchanged', () => {
    const v = view([dm('a'), conn('g', { syncing: true })])
    expect(v.yours.find((r) => r.id === 'g')!.meta).toEqual(['Gmail', 'Syncing…'])
  })
})

// [[CHN1178]] group 5 (D1, D8, D9, D10): one row model. Every connection kind x status x principal gets the menu `rowActions` says, and a Gmail row and a connector row in the same state differ in nothing but what the connection cannot do.
describe('CHN1178: one row model', () => {
  const ABILITIES: ConnectorAbilities = {
    oauth: new Set(['outlook']),
    syncable: new Set(['outlook', 'zernio-dms']),
  }
  const kinds: [string, Partial<ConnectionLike>, { syncable: boolean; reconnectable: boolean }][] = [
    ['gmail', {}, { syncable: true, reconnectable: true }],
    [
      'oauth connector, syncable',
      { provider: 'microsoft', connector: 'outlook' },
      { syncable: true, reconnectable: true },
    ],
    [
      'direct connector, syncable',
      { provider: 'zernio', connector: 'zernio-dms' },
      { syncable: true, reconnectable: false },
    ],
    ['connector without sync', { provider: 'acme', connector: 'acme-mail' }, { syncable: false, reconnectable: false }],
  ]
  const cases: [
    string,
    Partial<ConnectionLike>,
    { syncable: boolean; reconnectable: boolean },
    string,
    boolean,
    boolean,
  ][] = []
  for (const [kind, over, ability] of kinds)
    for (const status of ['active', 'reauth_required'])
      for (const own of [true, false])
        for (const write of [true, false]) cases.push([kind, over, ability, status, own, write])

  it.each(cases)(
    "%s, %s, own %s, write %s: the menu is the one rule's output",
    (_k, over, ability, status, own, write) => {
      const v = view([conn('a', { ...over, status, owner_id: own ? ME : OTHER })], {
        scopes: write ? ['connections:read', 'connections:write'] : ['connections:read'],
        connectors: ABILITIES,
      })
      const r = [...v.yours, ...v.others][0]!
      expect(r.actions).toEqual(rowActions(status, own, write, ability))
      // the rule itself, spelled out once
      const expected = ['settings']
      if (write) {
        if (status === 'active' && ability.syncable) expected.push('sync')
        if (own && status !== 'active' && ability.reconnectable) expected.push('reconnect')
        expected.push('disconnect')
      }
      expect(r.actions).toEqual(expected)
    },
  )

  it('a Gmail row and an Outlook row in the same state have the same menu and the same badge', () => {
    for (const status of ['active', 'reauth_required', 'suspended']) {
      const v = view([conn('g', { status }), conn('o', { status, provider: 'microsoft', connector: 'outlook' })], {
        connectors: ABILITIES,
      })
      const [g, o] = [v.yours.find((r) => r.id === 'g')!, v.yours.find((r) => r.id === 'o')!]
      expect(o.actions).toEqual(g.actions)
      expect(o.status).toEqual(g.status)
    }
  })

  it('without the connector list (a failed or refused read), a connector row offers neither Sync now nor Reconnect', () => {
    const v = view([conn('o', { provider: 'microsoft', connector: 'outlook' })])
    expect(v.yours[0]!.actions).toEqual(['settings', 'disconnect'])
  })

  it.each([
    ['reauth_required', true, 'Needs reconnect'],
    ['reauth_required', false, 'Needs attention'],
    ['active', false, 'Connected'],
    ['suspended', false, 'Suspended'],
  ])(
    'statusOf(%s, reconnectable %s) reads %s, the same on the row and the settings view',
    (status, reconnectable, text) => {
      expect(statusOf(status, reconnectable).text).toBe(text)
    },
  )

  it('the row badge for a direct connector reads Needs attention, for Outlook Needs reconnect', () => {
    const v = view(
      [
        conn('d', { status: 'reauth_required', provider: 'zernio', connector: 'zernio-dms' }),
        conn('o', { status: 'reauth_required', provider: 'microsoft', connector: 'outlook' }),
      ],
      { connectors: ABILITIES },
    )
    expect(v.yours.find((r) => r.id === 'd')!.status.text).toBe('Needs attention')
    expect(v.yours.find((r) => r.id === 'o')!.status.text).toBe('Needs reconnect')
  })
})

// [[CHN1178]] group 8 (D11): one code-to-words table. The page's own sources define the sync codes' words once.
describe('CHN1178: one error table', () => {
  it('only view-model.ts words a sync code, whoever the provider', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const dir = new URL('.', import.meta.url)
    const sources = readdirSync(dir).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    const tables = sources.filter((f) =>
      /Reconnect to resume syncing|Zernio no longer accepts/.test(readFileSync(new URL(f, dir), 'utf8')),
    )
    expect(tables).toEqual(['view-model.ts'])
  })
  it('Zernio and Google codes read as before; an unknown code reads Last sync failed.', () => {
    const meta = (code: string) =>
      view([conn('a', { last_error_code: code, provider: 'zernio', connector: 'zernio-dms' })]).yours[0]!.meta.at(-1)
    expect(meta('zernio_key_rejected')).toBe('Zernio no longer accepts this workspace’s API key. (zernio_key_rejected)')
    expect(meta('who_knows')).toBe('Last sync failed. (who_knows)')
  })
})
