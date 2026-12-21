import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { MIGRATIONS_DIR, buildMigrationPrefix, splitStatements, withLocalD1 } from './test/index.js'

// [[API1092]] D31 (1092.2, 1092.4): `0016` rebuilds `forms` (a parent: `form_allowed_origins`, `message_sources` and `thread_sources` reference it) to add `intake` ('browser' | 'none'), make
// `public_id` nullable and replace `forms_identity_field` with the intake-aware CHECKs. The tree side is built through `0015` with `buildMigrationPrefix` ([[API1090]] 1090.18), never from a hand-kept list.
const THROUGH = '0015_inbound_webhooks.sql'
const STEP_NAME = '0016_forms_intake.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const THREAD = id(0xf1)
const MESSAGE = id(0xf2)
const AT = '2026-10-22T09:00:00.000Z'
const GONE_AT = '2026-10-25T09:00:00.000Z'
const FORM_A = id(0xa1) // live, two allowed origins, the source of a message and a thread
const FORM_B = id(0xa2) // live, no origins
const FORM_C = id(0xa3) // deleted
const PID = (c: string) => `frm_${c.repeat(26)}`

const agentAndForm = (fid: string, name: string, publicId: string, extra = '', deleted = false) => `
INSERT INTO principals (id, kind, created_at) VALUES ('${fid}', 'agent', '${AT}');
INSERT INTO agents (id, name, scopes, created_by, created_at, updated_at) VALUES ('${fid}', '${name}', '[]', '${USER}', '${AT}', '${AT}');
INSERT INTO forms (id, name, public_id, enabled, email_field, phone_field, name_field, consent_text, challenge, created_by, created_at, updated_at, deleted_at) VALUES ('${fid}', '${name}', '${publicId}', 1, 'email', ${extra || 'NULL'}, 'name', NULL, 'none', '${USER}', '${AT}', '${AT}', ${deleted ? `'${GONE_AT}'` : 'NULL'});
`
const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
${agentAndForm(FORM_A, 'Contact', PID('a'), "'phone'")}
${agentAndForm(FORM_B, 'Newsletter', PID('b'))}
${agentAndForm(FORM_C, 'Old promo', PID('c'), '', true)}
INSERT INTO form_allowed_origins (id, form_id, origin, created_at) VALUES ('${id(0xc1)}', '${FORM_A}', 'https://a.test', '${AT}'), ('${id(0xc2)}', '${FORM_A}', 'https://b.test', '${AT}');
INSERT INTO message_sources (id, message_id, form_id, provider_message_id, provider_thread_id, created_by, created_at) VALUES ('${id(0xd1)}', '${MESSAGE}', '${FORM_A}', 'sub-1', 'sub-1', '${FORM_A}', '${AT}');
INSERT INTO thread_sources (id, thread_id, form_id, provider_thread_id, created_by, created_at) VALUES ('${id(0xd2)}', '${THREAD}', '${FORM_A}', 'sub-1', '${FORM_A}', '${AT}');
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
/** The prefix alone, over the same data: what the table was before `0016`. */
const prior = <T>(read: (d1: D1Like) => Promise<T>): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await apply(d1, SEED)
      return read(d1)
    },
    { migrate: false },
  )

const masterSql = async (d1: D1Like, name: string) =>
  (await rows<{ sql: string }>(d1, `SELECT sql FROM sqlite_master WHERE name = '${name}'`))[0]?.sql ?? ''
/** The text of one named table CHECK, balanced to its closing parenthesis. */
function checkText(tableSql: string, name: string): string {
  const at = tableSql.indexOf(`CONSTRAINT ${name} CHECK (`)
  if (at < 0) return ''
  let depth = 0
  for (let i = tableSql.indexOf('(', at); i < tableSql.length; i++) {
    if (tableSql[i] === '(') depth++
    else if (tableSql[i] === ')' && --depth === 0) return tableSql.slice(at, i + 1)
  }
  return ''
}
const KEPT = [
  'forms_name_length',
  'forms_public_id_shape',
  'forms_enabled',
  'forms_email_field_shape',
  'forms_phone_field_shape',
  'forms_name_field_shape',
  'forms_consent_text_length',
  'forms_challenge',
  'forms_created_at_timestamp',
  'forms_updated_at_timestamp',
  'forms_deleted_at_timestamp',
  'forms_fields_distinct',
]

/** `text` with `from` replaced by `to`; throws when `from` is not there, so a mutation can never be the unchanged text. */
function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the migration no longer holds: ${from}`)
  return text.replace(from, () => to)
}

let counter = 0
const insertForm = async (d1: D1Like, over: Record<string, unknown> = {}) => {
  counter++
  const fid = id(0x3000 + counter)
  const row = {
    id: fid,
    name: `Matrix ${counter}`,
    intake: 'browser',
    public_id: `frm_${counter.toString().padStart(26, 'e')}`.slice(0, 30),
    email_field: 'email',
    challenge: 'none',
    created_by: USER,
    created_at: AT,
    updated_at: AT,
    ...over,
  }
  const setup = [
    d1.prepare('INSERT INTO principals (id, kind, created_at) VALUES (?, ?, ?)').bind(fid, 'agent', AT),
    d1
      .prepare('INSERT INTO agents (id, name, scopes, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(fid, `agent ${counter}`, '[]', USER, AT, AT),
  ]
  const keys = Object.keys(row)
  const insert = d1
    .prepare(`INSERT INTO forms (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...keys.map((k) => (row as Record<string, unknown>)[k]))
  return d1.batch([...setup, insert]).then(
    () => null,
    (err: Error) => err.message,
  )
}
/** A well-formed captured form: no public id, no identity field, no consent text, challenge none. */
const captured = (over: Record<string, unknown> = {}) => ({
  intake: 'none',
  public_id: null,
  email_field: null,
  ...over,
})

describe('0016 over a populated database (1092.2, 1092.4)', () => {
  it('rebuilds forms keeping every row, id and child, every form browser, and the foreign keys sound', async () => {
    const pre = await prior((d1) => rows(d1, 'SELECT * FROM forms ORDER BY id'))
    expect(pre).toHaveLength(3)
    await upgraded(async (d1) => {
      const post = await rows(d1, 'SELECT * FROM forms ORDER BY id')
      expect(post).toHaveLength(3)
      for (const [i, row] of post.entries()) {
        const { intake, ...rest } = row as Record<string, unknown>
        expect(intake).toBe('browser')
        expect(rest).toEqual(pre[i])
      }
      expect(await rows(d1, 'SELECT id FROM forms WHERE deleted_at IS NOT NULL')).toEqual([{ id: FORM_C }])
      expect(await rows(d1, 'SELECT form_id, origin FROM form_allowed_origins ORDER BY origin')).toEqual([
        { form_id: FORM_A, origin: 'https://a.test' },
        { form_id: FORM_A, origin: 'https://b.test' },
      ])
      expect(await rows(d1, 'SELECT form_id FROM message_sources')).toEqual([{ form_id: FORM_A }])
      expect(await rows(d1, 'SELECT form_id FROM thread_sources')).toEqual([{ form_id: FORM_A }])
      expect(await rows(d1, 'SELECT count(*) AS n FROM agents WHERE id IN (SELECT id FROM forms)')).toEqual([{ n: 3 }])
      // the children still name the rebuilt table (a rename-aside rewrite would have pointed them at a moved name)
      for (const child of ['form_allowed_origins', 'message_sources', 'thread_sources'])
        expect(await masterSql(d1, child)).toMatch(/REFERENCES "?forms"? \(id\)/)
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })

  it('re-creates idx_forms_live_name and every kept CHECK exactly, drops forms_identity_field, and adds the three intake CHECKs', async () => {
    const pre = await prior(async (d1) => ({
      table: await masterSql(d1, 'forms'),
      index: await masterSql(d1, 'idx_forms_live_name'),
    }))
    await upgraded(async (d1) => {
      const table = await masterSql(d1, 'forms')
      expect(await masterSql(d1, 'idx_forms_live_name')).toBe(pre.index)
      for (const name of KEPT) {
        expect(checkText(pre.table, name), `${name} existed before`).not.toBe('')
        expect(checkText(table, name), name).toBe(checkText(pre.table, name))
      }
      expect(table).not.toContain('forms_identity_field')
      for (const name of ['forms_intake', 'forms_browser_form', 'forms_captured_form'])
        expect(checkText(table, name), name).not.toBe('')
      expect(table).toMatch(/public_id TEXT\s+(CONSTRAINT|UNIQUE|CHECK)/i)
      expect(table).not.toMatch(/public_id TEXT NOT NULL/)
      // no new name index (1092.2): the live-name index is the only index `forms` has besides its unique public_id
      const idx = (await rows<{ name: string }>(d1, "SELECT name FROM pragma_index_list('forms')")).map((r) => r.name)
      expect(idx.filter((n) => !n.startsWith('sqlite_autoindex')).sort()).toEqual(['idx_forms_live_name'])
    })
  })

  it('mutation: a migration that forgets to re-create idx_forms_live_name fails the index comparison', async () => {
    const text = step()
    const match = /CREATE UNIQUE INDEX idx_forms_live_name[^;]*;/.exec(text)
    expect(match).not.toBeNull()
    const pre = await prior((d1) => masterSql(d1, 'idx_forms_live_name'))
    await upgraded(
      async (d1) => {
        expect(await masterSql(d1, 'idx_forms_live_name')).not.toBe(pre)
      },
      swap(text, match![0], ''),
    )
  })
})

describe('the CHECKs of the rebuilt forms (D31, one case per shape)', () => {
  const refused = (name: string, err: string | null) => {
    expect(err, name).not.toBeNull()
    expect(err).toContain(name)
  }
  it('accepts a valid browser row and a valid captured row', async () => {
    await upgraded(async (d1) => {
      expect(await insertForm(d1)).toBeNull()
      expect(await insertForm(d1, captured())).toBeNull()
      expect(await insertForm(d1, captured({ name_field: null }))).toBeNull()
    })
  })

  it('refuses a browser row with no public_id', async () => {
    await upgraded(async (d1) => refused('forms_browser_form', await insertForm(d1, { public_id: null })))
  })
  it('refuses a browser row with no identity field', async () => {
    await upgraded(async (d1) => refused('forms_browser_form', await insertForm(d1, { email_field: null })))
  })
  it('refuses a none row with a public_id', async () => {
    await upgraded(async (d1) =>
      refused('forms_captured_form', await insertForm(d1, captured({ public_id: PID('f') }))),
    )
  })
  it('refuses a none row with an identity field, a name field or consent text', async () => {
    await upgraded(async (d1) => {
      refused('forms_captured_form', await insertForm(d1, captured({ email_field: 'email' })))
      refused('forms_captured_form', await insertForm(d1, captured({ phone_field: 'phone' })))
      refused('forms_captured_form', await insertForm(d1, captured({ name_field: 'name' })))
      refused('forms_captured_form', await insertForm(d1, captured({ consent_text: 'I agree' })))
    })
  })
  it("refuses a none row with challenge 'turnstile'", async () => {
    await upgraded(async (d1) =>
      refused('forms_captured_form', await insertForm(d1, captured({ challenge: 'turnstile' }))),
    )
  })
  it('refuses an unknown intake', async () => {
    await upgraded(async (d1) => refused('forms_intake', await insertForm(d1, { intake: 'api' })))
  })
  it('keeps public_id shape-checked and unique when set', async () => {
    await upgraded(async (d1) => {
      refused('forms_public_id_shape', await insertForm(d1, { public_id: 'frm_short' }))
      expect(await insertForm(d1, { public_id: PID('g') })).toBeNull()
      expect(await insertForm(d1, { public_id: PID('g') })).toMatch(/UNIQUE/)
      // two captured forms (null public ids) never collide on it
      expect(await insertForm(d1, captured())).toBeNull()
      expect(await insertForm(d1, captured())).toBeNull()
    })
  })
  it('shares one live name across both kinds, NOCASE', async () => {
    await upgraded(async (d1) => {
      expect(await insertForm(d1, captured({ name: 'Demo request' }))).toBeNull()
      expect(await insertForm(d1, captured({ name: 'DEMO request' }))).toMatch(/UNIQUE/)
      expect(await insertForm(d1, { name: 'demo REQUEST' })).toMatch(/UNIQUE/)
    })
  })
})
