import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { MIGRATIONS_DIR, buildMigrationPrefix, splitStatements, withLocalD1 } from './test/index.js'

// [[API1090]] D3: `0014` over a populated database. It adds the `inbound_endpoints` table with every column of D3 and D35 and its indexes; existing rows are untouched.
const THROUGH = '0013_form_submission_kind.sql'
const STEP_NAME = '0014_inbound_endpoints.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO principals (id, kind, created_at) VALUES ('${id(0xe1)}', 'agent', '${AT}');
INSERT INTO agents (id, name, scopes, created_by, created_at, updated_at) VALUES ('${id(0xe1)}', 'Site', '[]', '${USER}', '${AT}', '${AT}');
INSERT INTO forms (id, name, public_id, enabled, email_field, name_field, created_by, created_at, updated_at) VALUES ('${id(0xe1)}', 'Site', 'frm_aaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'email', 'name', '${USER}', '${AT}', '${AT}');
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

const pid = (c: string) => `inb_${c.repeat(26)}`
let counter = 0
const agent = async (d1: D1Like) => {
  counter++
  const a = id(0x1000 + counter)
  await d1.prepare("INSERT INTO principals (id, kind, created_at) VALUES (?, 'agent', ?)").bind(a, AT).run()
  await d1
    .prepare(`INSERT INTO agents (id, name, scopes, created_by, created_at, updated_at) VALUES (?, ?, '[]', ?, ?, ?)`)
    .bind(a, `agent-${counter}`, USER, AT, AT)
    .run()
  return a
}
const insert = async (d1: D1Like, over: Record<string, unknown> = {}) => {
  const a = (over.agent_id as string | undefined) ?? (await agent(d1))
  const row = {
    id: a,
    agent_id: a,
    name: `endpoint-${counter}`,
    public_id: pid('0123456789abcdefghjkmnpqrstvwxyz'[counter % 32]!),
    scheme: 'none',
    created_by: USER,
    created_at: AT,
    updated_at: AT,
    ...over,
  }
  const keys = Object.keys(row)
  return d1
    .prepare(`INSERT INTO inbound_endpoints (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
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

describe('0014 over a populated database (D3)', () => {
  it('creates inbound_endpoints with every D3 and D35 column and its indexes, and leaves existing rows and the catalogue sound', async () => {
    await upgraded(async (d1) => {
      const cols = (await rows<{ name: string }>(d1, "SELECT name FROM pragma_table_info('inbound_endpoints')")).map(
        (r) => r.name,
      )
      expect(cols.sort()).toEqual(
        [
          'id',
          'name',
          'public_id',
          'scheme',
          'signature_header',
          'signature_encoding',
          'signature_prefix',
          'event_id_header',
          'event_id_field',
          'agent_id',
          'integration',
          'previous_public_id',
          'previous_public_id_until',
          'created_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ].sort(),
      )
      const indexes = (await rows<{ name: string }>(d1, "SELECT name FROM pragma_index_list('inbound_endpoints')")).map(
        (r) => r.name,
      )
      expect(indexes).toContain('idx_inbound_endpoints_live_name')
      expect(await rows(d1, 'SELECT id, name FROM forms')).toEqual([{ id: id(0xe1), name: 'Site' }])
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })

  it('refuses an unknown scheme and an unknown encoding, and takes each named scheme including integration', async () => {
    await upgraded(async (d1) => {
      expect(await insert(d1, { scheme: 'rsa' })).toMatch(/CHECK/)
      expect(await insert(d1, { scheme: 'hmac', signature_header: 'X', signature_encoding: 'base32' })).toMatch(/CHECK/)
      for (const [i, scheme] of ['hmac', 'hmac_timestamped', 'standard_webhooks', 'none', 'integration'].entries())
        expect(await insert(d1, { scheme, public_id: pid('hjkmn'[i]!) })).toBeNull()
    })
  })

  it('two live rows of one name are refused (the name pattern is lower case), a deleted and a live one are not', async () => {
    await upgraded(async (d1) => {
      expect(await insert(d1, { name: 'github', public_id: pid('a') })).toBeNull()
      expect(await insert(d1, { name: 'github', public_id: pid('b') })).toMatch(/UNIQUE/)
      expect(await insert(d1, { name: 'GitHub', public_id: pid('c') })).toMatch(/CHECK/)
      await d1.prepare("UPDATE inbound_endpoints SET deleted_at = ? WHERE name = 'github'").bind(AT).run()
      expect(await insert(d1, { name: 'github', public_id: pid('d') })).toBeNull()
    })
  })

  it('refuses a public id of the wrong shape or prefix, and a repeated public id', async () => {
    await upgraded(async (d1) => {
      expect(await insert(d1, { public_id: 'frm_aaaaaaaaaaaaaaaaaaaaaaaaaa' })).toMatch(/CHECK/)
      expect(await insert(d1, { public_id: 'inb_short' })).toMatch(/CHECK/)
      expect(await insert(d1, { public_id: pid('i') })).toMatch(/CHECK/)
      expect(await insert(d1, { public_id: pid('e') })).toBeNull()
      expect(await insert(d1, { public_id: pid('e') })).toMatch(/UNIQUE/)
    })
  })

  it('mutation: an index on name without the live-row predicate refuses the deleted-and-live pair', async () => {
    const sql = swap(step(), 'WHERE deleted_at IS NULL', '')
    await upgraded(async (d1) => {
      expect(await insert(d1, { name: 'github', public_id: pid('f') })).toBeNull()
      await d1.prepare("UPDATE inbound_endpoints SET deleted_at = ? WHERE name = 'github'").bind(AT).run()
      expect(await insert(d1, { name: 'github', public_id: pid('g') })).toMatch(/UNIQUE/)
    }, sql)
  })

  it('mutation: a table without the scheme CHECK takes an unknown scheme', async () => {
    const text = step()
    const match = /scheme TEXT NOT NULL[^,]*CHECK \([^)]*\)[^,]*,/.exec(text)
    expect(match).not.toBeNull()
    const sql = swap(text, match![0], 'scheme TEXT NOT NULL,')
    await upgraded(async (d1) => {
      expect(await insert(d1, { scheme: 'rsa' })).toBeNull()
    }, sql)
  })
})
