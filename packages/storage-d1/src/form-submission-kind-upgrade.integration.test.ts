import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { MIGRATIONS_DIR, buildMigrationPrefix, splitStatements, withLocalD1 } from './test/index.js'

// [[API1087]] D19, D30: `0013` over a populated database. It adds the `form_submission` kind row and converts the captured form interactions of kind `message` to it;
// the email interactions, a form-channel reaction and a logged interaction are untouched, no event is written, and `interactions_append_only` is exactly as `0002` defines it.
const THROUGH = '0012_connection_connectors.sql'
const STEP_NAME = '0013_form_submission_kind.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
const FORM_MESSAGE = id(0x103)
const FORM_REACTION = id(0x104)
const LOGGED = id(0x105)
// The harness seed holds two captured email interactions (0x101, 0x102); a form conversation (a submission and a reaction), a logged call and an event are added.
const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO threads (id, channel, subject, created_by, created_at) VALUES ('${id(0xf4)}', 'form', 'Demo', '${USER}', '${AT}');
INSERT INTO messages (id, thread_id, channel, kind, external_id, occurred_at, preview, content_key, version, created_by, created_at) VALUES
  ('${id(0xf5)}', '${id(0xf4)}', 'form', 'message', 'ext-3', '${AT}', 'Hi', 'key-3', 1, '${USER}', '${AT}'),
  ('${id(0xf6)}', '${id(0xf4)}', 'form', 'reaction', 'ext-4', '${AT}', 'Yes', NULL, 1, '${USER}', '${AT}');
INSERT INTO interactions (id, kind, channel, thread_id, message_id, direction, occurred_at, created_by, created_at) VALUES
  ('${FORM_MESSAGE}', 'message', 'form', '${id(0xf4)}', '${id(0xf5)}', 'inbound', '${AT}', '${USER}', '${AT}'),
  ('${FORM_REACTION}', 'reaction', 'form', '${id(0xf4)}', '${id(0xf6)}', 'inbound', '${AT}', '${USER}', '${AT}');
INSERT INTO interactions (id, kind, channel, direction, occurred_at, origin, created_by, created_at, updated_at) VALUES
  ('${LOGGED}', 'call', 'phone', 'outbound', '${AT}', 'logged', '${USER}', '${AT}', '${AT}');
INSERT INTO events (id, actor_id, type, resource_type, resource_id, "before", "after", created_at) VALUES
  ('${id(0x171)}', '${USER}', 'interaction.created', 'interaction', '${FORM_MESSAGE}', NULL, '{"kind":"message"}', '${AT}');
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

const kinds = async (d1: D1Like) =>
  Object.fromEntries(
    (await rows<{ id: string; kind: string }>(d1, 'SELECT id, kind FROM interactions ORDER BY id')).map((r) => [
      r.id,
      r.kind,
    ]),
  )
const trigger = (d1: D1Like) =>
  rows<{ sql: string }>(d1, "SELECT sql FROM sqlite_master WHERE name = 'interactions_append_only'").then(
    (r) => r[0]?.sql,
  )

/** `text` with `from` replaced by `to`; throws when `from` is not there, so a mutation can never be the unchanged text. */
function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the migration no longer holds: ${from}`)
  return text.replace(from, () => to)
}

describe('0013 over a populated database (D19, D30)', () => {
  it('converts the captured form submission and nothing else, and adds the kind row', async () => {
    await upgraded(async (d1) => {
      expect(await kinds(d1)).toEqual({
        [id(0x101)]: 'message',
        [id(0x102)]: 'message',
        [FORM_MESSAGE]: 'form_submission',
        [FORM_REACTION]: 'reaction',
        [LOGGED]: 'call',
      })
      expect(await rows(d1, "SELECT kind FROM interaction_kinds WHERE kind = 'form_submission'")).toHaveLength(1)
    })
  })

  it('writes no event, keeps the past image as it was, and leaves the catalogue sound', async () => {
    await upgraded(async (d1) => {
      expect(await rows(d1, 'SELECT id, "after" FROM events')).toEqual([{ id: id(0x171), after: '{"kind":"message"}' }])
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })

  it('leaves interactions_append_only exactly as 0002 defines it, and an UPDATE of a captured row is still refused', async () => {
    const original = await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
        return trigger(d1)
      },
      { migrate: false },
    )
    expect(original).toContain('CREATE TRIGGER interactions_append_only')
    await upgraded(async (d1) => {
      expect(await trigger(d1)).toBe(original)
      const refused = await d1
        .prepare("UPDATE interactions SET kind = 'message' WHERE id = ?")
        .bind(FORM_MESSAGE)
        .run()
        .then(
          () => null,
          (err: Error) => err.message,
        )
      expect(refused).toMatch(/append_only/)
    })
  })

  it('mutation: converting every captured message (no channel = form) is caught by the email rows', async () => {
    const sql = swap(
      step(),
      "origin = 'captured' AND channel = 'form' AND kind = 'message'",
      "origin = 'captured' AND kind = 'message'",
    )
    await upgraded(async (d1) => {
      expect((await kinds(d1))[id(0x101)]).toBe('form_submission')
    }, sql)
  })

  it('mutation: a step that does not re-create the trigger leaves it gone, which the identical-SQL case reports', async () => {
    const statements = splitStatements(step()).filter((s) => !/^CREATE TRIGGER interactions_append_only/.test(s))
    expect(statements.length).toBeLessThan(splitStatements(step()).length)
    await upgraded(
      async (d1) => {
        expect(await trigger(d1)).toBeUndefined()
      },
      `${statements.join(';\n')};`,
    )
  })
})
