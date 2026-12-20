import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { MIGRATIONS_DIR, buildMigrationPrefix, splitStatements, withLocalD1 } from './test/index.js'

// [[API1091]] D10, D11, D12: `0015` over a populated database. It adds the `inbound_webhooks` table (the receipt of a provider's delivery) with its indexes and foreign keys; existing rows are untouched.
// The tree side is built through `0015` with `buildMigrationPrefix` ([[API1090]] 1090.18), never from a hand-kept list, so a later migration of the batch does not edit this file.
const THROUGH = '0014_inbound_endpoints.sql'
const STEP_NAME = '0015_inbound_webhooks.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const ENDPOINT = id(0xe1)
const OTHER_ENDPOINT = id(0xe2)
const MESSAGE = id(0xf2)
const AT = '2026-10-22T09:00:00.000Z'
const agentAndEndpoint = (eid: string, name: string, publicId: string) => `
INSERT INTO principals (id, kind, created_at) VALUES ('${eid}', 'agent', '${AT}');
INSERT INTO agents (id, name, scopes, created_by, created_at, updated_at) VALUES ('${eid}', '${name}', '[]', '${USER}', '${AT}', '${AT}');
INSERT INTO inbound_endpoints (id, name, public_id, scheme, agent_id, created_by, created_at, updated_at) VALUES ('${eid}', '${name}', '${publicId}', 'none', '${eid}', '${USER}', '${AT}', '${AT}');
`
const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
${agentAndEndpoint(ENDPOINT, 'github', 'inb_aaaaaaaaaaaaaaaaaaaaaaaaaa')}
${agentAndEndpoint(OTHER_ENDPOINT, 'stripe', 'inb_bbbbbbbbbbbbbbbbbbbbbbbbbb')}
`

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]
const apply = async (d1: D1Like, text: string) => {
  const statements = splitStatements(text)
  if (statements.length > 0) await d1.batch(statements.map((s) => d1.prepare(s)))
}
const upgraded = <T>(read: (d1: D1Like) => Promise<T>, sql: string = step()): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await apply(d1, SEED)
      await apply(d1, sql)
      return read(d1)
    },
    { migrate: false },
  )

let counter = 0
const insert = async (d1: D1Like, over: Record<string, unknown> = {}) => {
  counter++
  const row = {
    id: id(0x2000 + counter),
    endpoint_id: ENDPOINT,
    endpoint: 'github',
    verified: 1,
    provider_event_id: null,
    content_type: 'application/json',
    size_bytes: 12,
    received_at: AT,
    storage_key: `orgs/o/inbound/${ENDPOINT}/${id(0x2000 + counter)}`,
    created_by: ENDPOINT,
    created_at: AT,
    updated_at: AT,
    ...over,
  }
  const keys = Object.keys(row)
  return d1
    .prepare(`INSERT INTO inbound_webhooks (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...keys.map((k) => (row as Record<string, unknown>)[k]))
    .run()
    .then(
      () => null,
      (err: Error) => err.message,
    )
}

/** `text` with `from` replaced by `to`; throws when `from` is not there, so a mutation can never be the unchanged text. */
function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the migration no longer holds: ${from}`)
  return text.replace(from, () => to)
}

describe('0015 over a populated database (D10, D11, D12)', () => {
  it('creates inbound_webhooks with the columns of D11 and D12 and its indexes and keys, and leaves existing rows and the catalogue sound', async () => {
    await upgraded(async (d1) => {
      const cols = (await rows<{ name: string }>(d1, "SELECT name FROM pragma_table_info('inbound_webhooks')")).map(
        (r) => r.name,
      )
      expect(cols.sort()).toEqual(
        [
          'id',
          'endpoint_id',
          'endpoint',
          'verified',
          'provider_event_id',
          'content_type',
          'size_bytes',
          'received_at',
          'body_deleted_at',
          'message_id',
          'storage_key',
          'created_by',
          'created_at',
          'updated_at',
        ].sort(),
      )
      const indexes = (await rows<{ name: string }>(d1, "SELECT name FROM pragma_index_list('inbound_webhooks')")).map(
        (r) => r.name,
      )
      expect(indexes).toContain('idx_inbound_webhooks_dedupe')
      const fks = (
        await rows<{ from: string; table: string }>(
          d1,
          'SELECT "from", "table" FROM pragma_foreign_key_list(\'inbound_webhooks\')',
        )
      )
        .map((r) => `${r.from}->${r.table}`)
        .sort()
      expect(fks).toEqual(['created_by->principals', 'endpoint_id->inbound_endpoints', 'message_id->messages'])
      expect(await rows(d1, 'SELECT id, name FROM inbound_endpoints ORDER BY name')).toEqual([
        { id: ENDPOINT, name: 'github' },
        { id: OTHER_ENDPOINT, name: 'stripe' },
      ])
      expect(await rows(d1, 'SELECT count(*) AS n FROM messages')).toEqual([{ n: 2 }])
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })

  it('the partial unique index refuses a second (endpoint_id, provider_event_id) and accepts two null ids, the same id on another endpoint, and another id on the same endpoint', async () => {
    await upgraded(async (d1) => {
      expect(await insert(d1, { provider_event_id: 'evt_1' })).toBeNull()
      expect(await insert(d1, { provider_event_id: 'evt_1' })).toMatch(/UNIQUE/)
      expect(await insert(d1, { provider_event_id: 'evt_2' })).toBeNull()
      expect(
        await insert(d1, {
          provider_event_id: 'evt_1',
          endpoint_id: OTHER_ENDPOINT,
          endpoint: 'stripe',
          created_by: OTHER_ENDPOINT,
        }),
      ).toBeNull()
      expect(await insert(d1, { provider_event_id: null })).toBeNull()
      expect(await insert(d1, { provider_event_id: null })).toBeNull()
    })
  })

  it('names its endpoint and its message by foreign key, and its author by principal', async () => {
    await upgraded(async (d1) => {
      expect(await insert(d1, { endpoint_id: id(0xdead) })).toMatch(/FOREIGN KEY/)
      expect(await insert(d1, { message_id: id(0xdead) })).toMatch(/FOREIGN KEY/)
      expect(await insert(d1, { created_by: id(0xdead) })).toMatch(/FOREIGN KEY/)
      expect(await insert(d1, { message_id: MESSAGE })).toBeNull()
    })
  })

  it('refuses a receipt that breaks a CHECK: verified outside 0 and 1, a negative size, an empty content type or event id, a malformed timestamp or id', async () => {
    await upgraded(async (d1) => {
      expect(await insert(d1, { verified: 2 })).toMatch(/CHECK/)
      expect(await insert(d1, { size_bytes: -1 })).toMatch(/CHECK/)
      expect(await insert(d1, { content_type: '' })).toMatch(/CHECK/)
      expect(await insert(d1, { provider_event_id: '' })).toMatch(/CHECK/)
      expect(await insert(d1, { received_at: 'yesterday' })).toMatch(/CHECK/)
      expect(await insert(d1, { body_deleted_at: 'yesterday' })).toMatch(/CHECK/)
      expect(await insert(d1, { id: 'not-a-uuid' })).toMatch(/CHECK/)
      expect(await insert(d1, { verified: 0, size_bytes: 0 })).toBeNull()
    })
  })

  it('mutation: a dedupe index that is not unique takes a second (endpoint_id, provider_event_id)', async () => {
    const sql = swap(
      step(),
      'CREATE UNIQUE INDEX idx_inbound_webhooks_dedupe',
      'CREATE INDEX idx_inbound_webhooks_dedupe',
    )
    await upgraded(async (d1) => {
      expect(await insert(d1, { provider_event_id: 'evt_1' })).toBeNull()
      expect(await insert(d1, { provider_event_id: 'evt_1' })).toBeNull()
    }, sql)
  })

  it('mutation: a table without the verified CHECK takes a verified of 2', async () => {
    const text = step()
    const match = /verified INTEGER NOT NULL[^,]*CHECK \([^)]*\)[^,]*,/.exec(text)
    expect(match).not.toBeNull()
    const sql = swap(text, match![0], 'verified INTEGER NOT NULL,')
    await upgraded(async (d1) => {
      expect(await insert(d1, { verified: 2 })).toBeNull()
    }, sql)
  })
})
