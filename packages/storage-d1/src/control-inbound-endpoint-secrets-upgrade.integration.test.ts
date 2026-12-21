import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { CONTROL_MIGRATIONS } from './control-migrations-manifest.js'
import { readMigrationState } from './migration-state.js'
import {
  CONTROL_MIGRATIONS_DIR,
  buildMigrationPrefix,
  proveUpgrade,
  recordMigrations,
  splitStatements,
  withLocalD1,
} from './test/index.js'

// [[API1095]] D5 (1095.2): control migration `0003` over a populated control database. It adds `inbound_endpoint_secrets` (sealed, append-only, keyed by `endpoint_id` with no foreign key: the endpoint lives in the CRM database).
// The seed is raw SQL at `0002`: the rows exist before the table does.
const THROUGH = '0002_webhook_conditions.sql'
const STEP_NAME = '0003_inbound_endpoint_secrets.sql'
const step = () => readFileSync(join(CONTROL_MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const AT = '2026-12-01T09:00:00.000Z'
const USER = id(0xb1)
const AGENT = id(0xa1)
const SUB = id(0x51)

const SEED = `
INSERT INTO webhook_subscriptions (id, agent_id, url, event_types, status, created_by, created_at, updated_at, deleted_at, conditions) VALUES
  ('${SUB}', '${AGENT}', 'https://example.com/a', '["interaction.created"]', 'active', '${USER}', '${AT}', '${AT}', NULL, NULL);
INSERT INTO webhook_secrets (id, subscription_id, sealed, key_version, created_by, created_at) VALUES
  ('${id(0x61)}', '${SUB}', 'sealed-1', 1, '${USER}', '${AT}');
`

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]

const upgraded = async <T>(read: (d1: D1Like) => Promise<T>, sql: string = step()): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, CONTROL_MIGRATIONS_DIR, THROUGH)
      await d1.batch(splitStatements(SEED).map((s) => d1.prepare(s)))
      await d1.batch(splitStatements(sql).map((s) => d1.prepare(s)))
      return read(d1)
    },
    { migrate: false },
  )

const secretRow = (over: Record<string, unknown> = {}) => ({
  id: id(0x71),
  endpoint_id: id(0xe1),
  sealed: 'sealed-text',
  key_version: 1,
  created_by: USER,
  created_at: AT,
  ...over,
})
const insert = (d1: D1Like, row: Record<string, unknown>) =>
  d1
    .prepare(
      `INSERT INTO inbound_endpoint_secrets (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
        .map(() => '?')
        .join(', ')})`,
    )
    .bind(...Object.values(row))
    .run()
    .then(
      () => null,
      (err: Error) => err.message,
    )

describe('control 0003 over a populated control database (D5)', () => {
  it('keeps every existing row and creates the table, its index and its append-only trigger', async () => {
    const report = await proveUpgrade({
      database: 'control',
      through: THROUGH,
      seed: SEED,
      step: { name: STEP_NAME, sql: step() },
      touches: [],
    })
    expect(report.compared).toMatchObject({})
    await upgraded(async (d1) => {
      const cols = (
        await rows<{ name: string }>(d1, "SELECT name FROM pragma_table_info('inbound_endpoint_secrets')")
      ).map((r) => r.name)
      expect(cols.sort()).toEqual(['created_at', 'created_by', 'endpoint_id', 'id', 'key_version', 'sealed'])
      const indexes = (
        await rows<{ name: string }>(d1, "SELECT name FROM pragma_index_list('inbound_endpoint_secrets')")
      ).map((r) => r.name)
      expect(indexes).toContain('idx_inbound_endpoint_secrets_endpoint')
      expect(
        await rows(
          d1,
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'inbound_endpoint_secrets'",
        ),
      ).toEqual([{ name: 'inbound_endpoint_secrets_append_only' }])
      expect(await rows(d1, 'SELECT id FROM webhook_secrets')).toEqual([{ id: id(0x61) }])
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })

  it('takes a row, refuses an UPDATE (append-only), and holds the conventions: a uuid key, a timestamp, a key version of 1 or more, non-empty sealed text', async () => {
    await upgraded(async (d1) => {
      expect(await insert(d1, secretRow())).toBeNull()
      expect(
        await d1
          .prepare('UPDATE inbound_endpoint_secrets SET sealed = ? WHERE id = ?')
          .bind('x', id(0x71))
          .run()
          .then(
            () => null,
            (e: Error) => e.message,
          ),
      ).toMatch(/append_only/)
      expect(await insert(d1, secretRow({ id: id(0x72), endpoint_id: 'not-a-key' }))).toMatch(/CHECK/)
      expect(await insert(d1, secretRow({ id: id(0x73), created_by: 'not-a-key' }))).toMatch(/CHECK/)
      expect(await insert(d1, secretRow({ id: id(0x74), created_at: 'yesterday' }))).toMatch(/CHECK/)
      expect(await insert(d1, secretRow({ id: id(0x75), key_version: 0 }))).toMatch(/CHECK/)
      expect(await insert(d1, secretRow({ id: id(0x76), sealed: '' }))).toMatch(/CHECK/)
      // no foreign key: the endpoint is in the CRM database, so a row for an endpoint this database has never seen is accepted
      expect(await rows(d1, "SELECT * FROM pragma_foreign_key_list('inbound_endpoint_secrets')")).toEqual([])
    })
  })
})

describe('the control manifest (D5)', () => {
  it('lists 0003 after 0002, and reads a control database without it as behind and with it as current', async () => {
    const names = CONTROL_MIGRATIONS.map((m) => m.name)
    expect(names).toEqual(['0001_genesis.sql', THROUGH, STEP_NAME])
    await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await buildMigrationPrefix(d1, CONTROL_MIGRATIONS_DIR, THROUGH)
        expect((await readMigrationState(d1, names)).status).toBe('behind')
        await recordMigrations(d1, [STEP_NAME])
        expect((await readMigrationState(d1, names)).status).toBe('current')
      },
      { migrate: false },
    )
  })
})
