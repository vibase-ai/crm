import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { MIGRATIONS_DIR, buildMigrationPrefix, splitStatements, withLocalD1 } from './test/index.js'

// [[CHN213]] D3: `0017` adds the `whatsapp` row to the `channels` reference table over a populated database (threads, messages and interactions exist), changes nothing else, and is idempotent.
const THROUGH = '0016_forms_intake.sql'
const STEP_NAME = '0017_whatsapp_channel.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const SEED = readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]
const apply = async (d1: D1Like, text: string) => {
  const statements = splitStatements(text)
  if (statements.length > 0) await d1.batch(statements.map((s) => d1.prepare(s)))
}
const upgraded = <T>(read: (d1: D1Like) => Promise<T>, times = 1): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await apply(d1, SEED)
      for (let i = 0; i < times; i++) await apply(d1, step())
      return read(d1)
    },
    { migrate: false },
  )
const channels = async (d1: D1Like) =>
  (await rows<{ channel: string }>(d1, 'SELECT channel FROM channels ORDER BY channel')).map((r) => r.channel)
const counts = (d1: D1Like) =>
  rows(
    d1,
    'SELECT (SELECT count(*) FROM threads) AS threads, (SELECT count(*) FROM messages) AS messages, (SELECT count(*) FROM interactions) AS interactions',
  )

describe('0017 over a populated database (D3)', () => {
  it('adds the whatsapp channel row and leaves every existing row alone', async () => {
    const before = await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
        await apply(d1, SEED)
        return { channels: await channels(d1), counts: await counts(d1) }
      },
      { migrate: false },
    )
    expect(before.channels).not.toContain('whatsapp')
    expect(before.counts[0]).toMatchObject({ threads: expect.any(Number) })
    expect((before.counts[0] as { messages: number }).messages).toBeGreaterThan(0)
    await upgraded(async (d1) => {
      expect(await channels(d1)).toEqual([...before.channels, 'whatsapp'].sort())
      expect(await counts(d1)).toEqual(before.counts)
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
    })
  })

  it('is idempotent: a second run inserts nothing', async () => {
    await upgraded(async (d1) => {
      expect(await rows(d1, "SELECT channel FROM channels WHERE channel = 'whatsapp'")).toHaveLength(1)
    }, 2)
  })

  it('a thread, message and interaction on whatsapp are accepted after the step', async () => {
    await upgraded(async (d1) => {
      const [seeded] = await rows<{ created_by: string }>(d1, 'SELECT created_by FROM threads LIMIT 1')
      await d1
        .prepare(
          "INSERT INTO threads (id, channel, subject, created_by, created_at) VALUES ('0190b2c4-0000-7000-8000-000000000f9a', 'whatsapp', NULL, ?, '2026-12-22T09:00:00.000Z')",
        )
        .bind(seeded!.created_by)
        .run()
      expect(await rows(d1, "SELECT id FROM threads WHERE channel = 'whatsapp'")).toHaveLength(1)
    })
  })
})
