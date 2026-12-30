// CHN1134 group 7: `@vibase/connector-zernio-dms` in the real bundle, once. The package composed through the real path (`prepareWorker`, the generated entry, `core.js`, a folder holding `connectors/zernio-dms.ts`) and run in Miniflare on migrated
// and bootstrapped databases, against a fake Zernio (never the real one): the schema lists the connector as a phone connector of the whatsapp channel, a signed delivery at `/connectors/zernio/webhooks` captures one whatsapp message threaded by the
// conversation's alias, an unknown sender stays an unattached `phone` identity with no contact, a known number links to its contact, and a bad signature is 401 and writes nothing.
// `connections.create` is a person's act and this harness has no sign-in provider, so the connection is seeded as that operation writes it (the phone identity and the connector's declared `contact_creation`, which is `none`: D6); the operation itself is proven over a phone connector in `@vibase/api`.
import { createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sealSetting } from '@vibase/api'
import { openControlDb, type D1Like } from '@vibase/storage-d1'
import { applyControlMigrations, applyMigrations } from '@vibase/storage-d1/test'
import { generateConfig } from './config.js'
import { parseSettings } from './settings.js'
import { validSettings } from './test-kit.js'
import zernioDms from '../../../connector-zernio-dms/src/index.js'
import { createFakeZernio } from '../../../connector-zernio-dms/src/fake-zernio.js'
import {
  ACCOUNT_ID,
  API_KEY,
  CONVERSATION_ID,
  OTHER_NUMBER,
  OWN_NUMBER,
  WEBHOOK_SECRET,
  envelope,
  message,
  outgoing,
} from '../../../connector-zernio-dms/src/fixtures.js'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { conv, messagesOf } from '../../../connector-zernio-dms/src/history.js'
import { buildRealCorePackage, REAL_VERSION, realCoreDeps } from './real-core-kit.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'
import { addConnector } from './test-kit.js'
import { prepareWorker } from './worker-build.js'

const AGENT_SCOPES = ['messages:read', 'contacts:read', 'contacts:write', 'schema:read', 'connections:read']
const KEY_BYTES = new Uint8Array(32).fill(7)

let pkg: string
const dirs: string[] = []
beforeAll(() => {
  pkg = buildRealCorePackage()
}, 180_000)
afterAll(() => {
  for (const d of [pkg, ...dirs]) rmSync(d, { recursive: true, force: true })
})

const SOURCE = fileURLToPath(new URL('../../../connector-zernio-dms/src/index.ts', import.meta.url))
/** The package as an operator installs it: in the folder's node_modules (a re-export of the repo's source here) and the one-line connector file. */
function addZernio(dir: string): void {
  addConnector(dir, REAL_VERSION, 'zernio-dms', "export { default } from '@vibase/connector-zernio-dms'\n")
  const pkgDir = join(dir, 'node_modules', '@vibase', 'connector-zernio-dms')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@vibase/connector-zernio-dms', version: REAL_VERSION, type: 'module', main: 'index.ts' }),
  )
  writeFileSync(join(pkgDir, 'index.ts'), `export { default } from ${JSON.stringify(SOURCE)}\n`)
}

/** A delivery signed as Zernio signs a v2 webhook: Standard Webhooks over the exact bytes, with node:crypto (never the connector's own helper). */
const sign = (body: string, secret = WEBHOOK_SECRET, id = 'msg_1', ts = Math.floor(Date.now() / 1000)) => ({
  'webhook-id': id,
  'webhook-timestamp': String(ts),
  'webhook-signature': `v1,${createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(`${id}.${ts}.${body}`)
    .digest('base64')}`,
})

describe('CHN213 D6, D13, D15: connector-zernio-dms in the real bundle', () => {
  it('lists the connector, captures a signed delivery as a whatsapp message with no contact, links a known number, and refuses a forged signature', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1134-folder-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
    addZernio(dir)
    const prepared = prepareWorker(realCoreDeps(pkg, dir), dir)
    expect(prepared.connectors).toEqual(['zernio-dms'])

    const root = mkdtempSync(join(tmpdir(), 'chn1134-mf-'))
    dirs.push(root)
    const logs: string[] = []
    const zernio = createFakeZernio({
      media: { '/api/v1/whatsapp/media/m1': [200, 'JPEGBYTES', 'image/jpeg'] },
    })
    const mf = new Miniflare({
      port: 0,
      modules: [
        { type: 'ESModule', path: join(root, 'worker.js'), contents: readFileSync(prepared.bundle, 'utf8') },
        { type: 'Text', path: join(root, 'vibase.schema.json'), contents: EMPTY_SCHEMA_FILE },
      ],
      modulesRoot: root,
      compatibilityDate: '2026-07-30',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      d1Databases: { DB: 'chn1134-db', CONTROL_DB: 'chn1134-control' },
      d1Persist: join(root, 'd1'),
      r2Buckets: ['BODIES'],
      r2Persist: false,
      workflows: {
        GMAIL_SYNC: { name: 'chn1134-gmail', className: 'GmailSyncWorkflow' },
        JOBS: { name: 'chn1134-jobs', className: 'JobWorkflow' },
      },
      workflowsPersist: false,
      bindings: {
        AUTH_PROVIDER: '',
        PUBLIC_BASE_URL: 'https://api.example.test',
        VERSION: '0.0.0',
        COMMIT: 'abc',
        CREDENTIALS_KEY: Buffer.from(KEY_BYTES).toString('base64'),
      },
      handleRuntimeStdio: (stdout: Readable, stderr: Readable) => {
        stdout.on('data', (d: Buffer) => logs.push(String(d)))
        stderr.on('data', (d: Buffer) => logs.push(String(d)))
      },
      // The fake Zernio is the only network the Worker has.
      outboundService: (request: Request) => zernio.fetch(request),
    })
    try {
      await mf.ready
      const d1 = (await mf.getD1Database('DB')) as unknown as D1Like
      const control = (await mf.getD1Database('CONTROL_DB')) as unknown as D1Like
      await applyMigrations(d1)
      await applyControlMigrations(control)
      const boot = await bootstrapD1(
        d1,
        {
          organizationName: 'Acme',
          email: 'boot@x.test',
          agentName: 'bot',
          authProvider: 'none',
          authOrgId: 'org_acme',
          scopes: AGENT_SCOPES,
        },
        { control: openControlDb(control) },
      )
      const call = async (
        path: string,
        init: { body?: string; headers?: Record<string, string>; key?: boolean } = {},
      ) => {
        const res = (await mf.dispatchFetch(`http://localhost${path}`, {
          method: init.body === undefined ? 'GET' : 'POST',
          headers: {
            'content-type': 'application/json',
            ...(init.key === false ? {} : { authorization: `Bearer ${boot.key}` }),
            ...init.headers,
          },
          ...(init.body === undefined ? {} : { body: init.body }),
        })) as unknown as Response
        const text = await res.text()
        return { status: res.status, body: text ? JSON.parse(text) : null }
      }
      const count = async (table: string) =>
        ((await d1.prepare(`select count(*) as n from ${table}`).first()) as { n: number }).n

      // The two settings, as the owner's route would store them: sealed under the instance key (CHN737 D3).
      const at = '2026-12-01T08:00:00.000Z'
      const apiKey = await sealSetting(KEY_BYTES, 1, API_KEY, crypto.getRandomValues(new Uint8Array(12)))
      const hook = await sealSetting(KEY_BYTES, 1, WEBHOOK_SECRET, crypto.getRandomValues(new Uint8Array(12)))
      for (const [name, sealed] of [
        ['api_key', apiKey],
        ['webhook_secret', hook],
      ] as const)
        await control
          .prepare(
            'insert into connector_settings (connector, name, value, secret, key_version, updated_at, updated_by) values (?, ?, ?, 1, ?, ?, ?)',
          )
          .bind('zernio', name, sealed.value, sealed.keyVersion, at, boot.userId)
          .run()

      // schema.get: the connector as a phone connector of the whatsapp channel.
      const schema = await call('/meta/v1/schema')
      expect(schema.status).toBe(200)
      expect(schema.body.connectors).toEqual([
        expect.objectContaining({
          id: 'zernio-dms',
          provider: 'zernio',
          channels: ['whatsapp'],
          capabilities: ['capture', 'send'],
          address_kind: 'phone',
        }),
      ])

      // The connection, as `connections.create` writes it for a phone connector that declares `contact_creation: none`.
      const [identityId, connectionId] = [
        '0190b2c4-0000-7000-8000-00000000c001',
        '0190b2c4-0000-7000-8000-00000000c002',
      ]
      await d1.batch([
        d1.prepare("insert or ignore into connection_providers (provider) values ('zernio')"),
        d1
          .prepare(
            "insert into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'phone', ?, 1, ?, ?, ?)",
          )
          .bind(identityId, OWN_NUMBER, boot.userId, at, at),
        d1
          .prepare(
            "insert into connections (id, provider, connector, capabilities, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at, exclude_group_addresses, exclude_personal_domains, contact_creation) values (?, 'zernio', 'zernio-dms', '[\"capture\",\"send\"]', ?, ?, ?, 'active', '[]', ?, ?, ?, ?, 1, 1, ?)",
          )
          .bind(
            connectionId,
            identityId,
            boot.userId,
            ACCOUNT_ID,
            at,
            boot.userId,
            at,
            at,
            zernioDms.contact_creation ?? 'sent',
          ),
      ])

      // A signed delivery with one attachment: captured, no contact, the unknown sender an unattached phone identity.
      const first = JSON.stringify(
        envelope({
          object: message({
            attachments: [{ type: 'image', url: '/api/v1/whatsapp/media/m1', mimeType: 'image/jpeg' }],
          }),
        }),
      )
      const delivered = await call('/connectors/zernio/webhooks', { key: false, body: first, headers: sign(first) })
      expect(delivered.status, JSON.stringify(delivered.body)).toBe(200)
      expect(delivered.body).toEqual({ handled: 1 })
      const list = await call('/api/v1/messages')
      expect(list.status).toBe(200)
      expect(list.body.data).toHaveLength(1)
      expect(list.body.data[0]).toMatchObject({ channel: 'whatsapp', external_id: message().id })
      expect(await count('contacts')).toBe(0)
      const stranger = (await d1
        .prepare("select contact_id, own from identities where kind = 'phone' and value = ?")
        .bind(OTHER_NUMBER)
        .first()) as {
        contact_id: string | null
        own: number
      } | null
      expect(stranger).toMatchObject({ contact_id: null })
      // The thread is keyed by Zernio's conversation id (the send address).
      const sources = (await d1.prepare('select provider_thread_id from thread_sources').all()).results as Array<{
        provider_thread_id: string
      }>
      expect(sources.map((r) => r.provider_thread_id)).toEqual([CONVERSATION_ID])
      // The attachment was fetched from the fake Zernio with the key, and only there.
      expect(zernio.requests.map((r) => [r.url, r.authorization])).toEqual([
        ['https://api.zernio.com/api/v1/whatsapp/media/m1', `Bearer ${API_KEY}`],
      ])

      // The same delivery again: Zernio retries, the message is captured once.
      const again = await call('/connectors/zernio/webhooks', { key: false, body: first, headers: sign(first) })
      expect(again.status).toBe(200)
      expect(((await call('/api/v1/messages')).body.data as unknown[]).length).toBe(1)

      // A message the business sent to a number nobody knows makes no contact either: this is where the connection's policy decides (`sent` would make one).
      const reply = JSON.stringify(
        envelope({
          type: 'message.sent',
          object: outgoing({ id: 'wamid.OUT1', conversationId: 'conv-out', senderId: ACCOUNT_ID }),
          conversation: {
            id: 'conv-out',
            platformConversationId: '14155550188',
            participantId: '14155550188',
            contactId: null,
          },
        }),
      )
      expect(
        (
          await call('/connectors/zernio/webhooks', {
            key: false,
            body: reply,
            headers: sign(reply, WEBHOOK_SECRET, 'msg_out'),
          })
        ).status,
      ).toBe(200)
      expect(await count('messages')).toBe(2)
      expect(await count('contacts')).toBe(0)
      expect(
        (
          (await d1
            .prepare("select contact_id from identities where kind = 'phone' and value = '+14155550188'")
            .first()) as { contact_id: string | null }
        ).contact_id,
      ).toBeNull()

      // A number already on a contact links to it: a second message from a known number.
      const known = await call('/api/v1/contacts', { body: JSON.stringify({ name: 'Lee Known' }) })
      expect(known.status, JSON.stringify(known.body)).toBe(201)
      await d1
        .prepare(
          "insert into identities (id, kind, value, own, contact_id, created_by, created_at, updated_at) values (?, 'phone', '+14155550177', 0, ?, ?, ?, ?)",
        )
        .bind('0190b2c4-0000-7000-8000-00000000c003', known.body.id, boot.userId, at, at)
        .run()
      const second = JSON.stringify(
        envelope({
          object: message({
            id: 'wamid.SECOND',
            conversationId: 'conv-known',
            senderPhoneNumber: '+14155550177',
            senderId: '14155550177',
          }),
          conversation: {
            id: 'conv-known',
            platformConversationId: '14155550177',
            participantId: '14155550177',
            contactId: null,
          },
        }),
      )
      expect(
        (
          await call('/connectors/zernio/webhooks', {
            key: false,
            body: second,
            headers: sign(second, WEBHOOK_SECRET, 'msg_2'),
          })
        ).status,
      ).toBe(200)
      expect(await count('messages')).toBe(3)
      expect(await count('contacts')).toBe(1)
      // The known number's identity is a participant of the second message's interaction; the stranger's phone identity is no contact's.
      const knownIdentity = '0190b2c4-0000-7000-8000-00000000c003'
      const participants = (await d1.prepare('select identity_id from interaction_participants').all())
        .results as Array<{ identity_id: string }>
      expect(participants.map((p) => p.identity_id)).toContain(knownIdentity)
      const stillStranger = (await d1
        .prepare("select contact_id from identities where kind = 'phone' and value = ?")
        .bind(OTHER_NUMBER)
        .first()) as { contact_id: string | null }
      expect(stillStranger.contact_id).toBeNull()

      // A forged signature and a stale one are 401 and write nothing.
      const before = [await count('messages'), await count('identities'), await count('contacts')]
      const third = JSON.stringify(envelope({ object: message({ id: 'wamid.THIRD' }) }))
      const forged = await call('/connectors/zernio/webhooks', {
        key: false,
        body: third,
        headers: sign(third, 'whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='),
      })
      expect([forged.status, forged.body.error.code]).toEqual([401, 'invalid_signature'])
      const stale = await call('/connectors/zernio/webhooks', {
        key: false,
        body: third,
        headers: sign(third, WEBHOOK_SECRET, 'msg_3', Math.floor(Date.now() / 1000) - 1000),
      })
      expect([stale.status, stale.body.error.code]).toEqual([401, 'invalid_signature'])
      expect([await count('messages'), await count('identities'), await count('contacts')]).toEqual(before)
    } catch (e) {
      console.error(logs.join('').slice(-3000))
      throw e
    } finally {
      await mf.dispose().catch(() => {})
    }
    expect(logs.join('')).not.toMatch(/connector_failed|\[connector\].*failed/)
    expect(logs.join('')).not.toContain(API_KEY)
  }, 240_000)
})

describe('CHN1126 group 9: the backfill and the hourly sweep in the real bundle', () => {
  it('binds both Workflows, the scheduled hour starts the sweep through core’s host, and a backfill started through its binding captures the history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1126-folder-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
    addZernio(dir)
    const prepared = prepareWorker(realCoreDeps(pkg, dir), dir)
    const config = (
      generateConfig as (...a: unknown[]) => { workflows: Array<{ binding: string; name: string; class_name: string }> }
    )(
      { compatibility_date: '2026-07-30' },
      parseSettings(JSON.stringify(validSettings()), '/s.json'),
      { worker: 'w.js', assets: 'a', migrations: 'm', controlMigrations: 'c' },
      {},
      (prepared as unknown as { workflows: unknown[] }).workflows,
    )
    const mine = config.workflows.filter((w) => w.binding.startsWith('CONNECTOR_ZERNIO_DMS_'))
    expect(mine.map((w) => w.name.replace(/-[^-]+$/, '')).sort()).toEqual([
      'vb-zernio-dms-backfill',
      'vb-zernio-dms-sweep',
    ])
    const bindings = Object.fromEntries(
      config.workflows.map((w) => [w.binding, { name: `chn1126-${w.binding.toLowerCase()}`, className: w.class_name }]),
    )

    // Everything the fake Zernio holds is recent, so the sweep's window (the instance's own start minus 48 hours) holds it.
    const hour = Date.now() - 3_600_000
    const zernio = createFakeZernio({
      conversationList: [conv(0, new Date(hour).toISOString())],
      history: { 'conv-0': messagesOf(0, 2, hour) },
    })
    const root = mkdtempSync(join(tmpdir(), 'chn1126-mf-'))
    dirs.push(root)
    const logs: string[] = []
    const mf = new Miniflare({
      port: 0,
      modules: [
        { type: 'ESModule', path: join(root, 'worker.js'), contents: readFileSync(prepared.bundle, 'utf8') },
        { type: 'Text', path: join(root, 'vibase.schema.json'), contents: EMPTY_SCHEMA_FILE },
      ],
      modulesRoot: root,
      compatibilityDate: '2026-07-30',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      d1Databases: { DB: 'chn1126-db', CONTROL_DB: 'chn1126-control' },
      d1Persist: join(root, 'd1'),
      r2Buckets: ['BODIES'],
      r2Persist: false,
      workflows: bindings,
      workflowsPersist: false,
      bindings: {
        AUTH_PROVIDER: '',
        PUBLIC_BASE_URL: 'https://api.example.test',
        VERSION: '0.0.0',
        COMMIT: 'abc',
        CREDENTIALS_KEY: Buffer.from(KEY_BYTES).toString('base64'),
      },
      handleRuntimeStdio: (stdout: Readable, stderr: Readable) => {
        stdout.on('data', (d: Buffer) => logs.push(String(d)))
        stderr.on('data', (d: Buffer) => logs.push(String(d)))
      },
      outboundService: (request: Request) => zernio.fetch(request),
    })
    try {
      await mf.ready
      const d1 = (await mf.getD1Database('DB')) as unknown as D1Like
      const control = (await mf.getD1Database('CONTROL_DB')) as unknown as D1Like
      await applyMigrations(d1)
      await applyControlMigrations(control)
      const boot = await bootstrapD1(
        d1,
        {
          organizationName: 'Acme',
          email: 'boot@x.test',
          agentName: 'bot',
          authProvider: 'none',
          authOrgId: 'org_acme',
          scopes: AGENT_SCOPES,
        },
        { control: openControlDb(control) },
      )
      const at = '2026-12-01T08:00:00.000Z'
      for (const [name, value] of [
        ['api_key', API_KEY],
        ['webhook_secret', WEBHOOK_SECRET],
      ] as const) {
        const sealed = await sealSetting(KEY_BYTES, 1, value, crypto.getRandomValues(new Uint8Array(12)))
        await control
          .prepare(
            'insert into connector_settings (connector, name, value, secret, key_version, updated_at, updated_by) values (?, ?, ?, 1, ?, ?, ?)',
          )
          .bind('zernio', name, sealed.value, sealed.keyVersion, at, boot.userId)
          .run()
      }
      const [identityId, connectionId] = [
        '0190b2c4-0000-7000-8000-00000000d001',
        '0190b2c4-0000-7000-8000-00000000d002',
      ]
      await d1.batch([
        d1.prepare("insert or ignore into connection_providers (provider) values ('zernio')"),
        d1
          .prepare(
            "insert into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'phone', ?, 1, ?, ?, ?)",
          )
          .bind(identityId, OWN_NUMBER, boot.userId, at, at),
        d1
          .prepare(
            "insert into connections (id, provider, connector, capabilities, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at, exclude_group_addresses, exclude_personal_domains, contact_creation) values (?, 'zernio', 'zernio-dms', '[\"capture\",\"send\"]', ?, ?, ?, 'active', '[]', ?, ?, ?, ?, 1, 1, ?)",
          )
          .bind(connectionId, identityId, boot.userId, ACCOUNT_ID, at, boot.userId, at, at, 'none'),
      ])
      const messages = async () =>
        (
          (await (
            await mf.dispatchFetch('http://localhost/api/v1/messages', {
              headers: { authorization: `Bearer ${boot.key}` },
            })
          ).json()) as { data: Array<{ id: string; channel: string; external_id: string }> }
        ).data
      const until = async (n: number) => {
        let got = await messages()
        for (let i = 0; i < 60 && got.length < n; i++) {
          await new Promise((r) => setTimeout(r, 500))
          got = await messages()
        }
        return got
      }

      // The scheduled event at a minute divisible by 60: the tick starts the sweep through core's real host, which lists the connection with its status.
      const worker = await mf.getWorker()
      await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date(Date.UTC(2026, 11, 18, 10, 0, 0)) })
      const swept = await until(2)
      expect(
        swept.map((m) => m.channel),
        logs.join(''),
      ).toEqual(['whatsapp', 'whatsapp'])
      expect(swept.map((m) => m.external_id).sort()).toEqual(['wamid.c0m0', 'wamid.c0m1'])

      // CHN1152 group 9 (D3, D7): the sweep ran before any backfill, so no success fact exists and the connection reads "not synced yet" on the REST surface.
      const syncState = async () => {
        const res = await mf.dispatchFetch(`http://localhost/meta/v1/connections/${connectionId}`, {
          headers: { authorization: `Bearer ${boot.key}` },
        })
        expect(res.status, logs.join('')).toBe(200)
        const body = (await res.json()) as { last_synced_at: string | null; last_error_code: string | null }
        return { last_synced_at: body.last_synced_at, last_error_code: body.last_error_code }
      }
      expect(await syncState()).toEqual({ last_synced_at: null, last_error_code: null })

      // A backfill started through its binding: the same history again, captured once (the connection is already holding it).
      const env = await mf.getBindings<Record<string, { create(o: unknown): Promise<unknown> }>>()
      const older = createFakeZernio({ conversationList: [conv(1)], history: { 'conv-1': messagesOf(1, 3) } })
      zernio.fetch = older.fetch
      await env.CONNECTOR_ZERNIO_DMS_BACKFILL!.create({ id: connectionId, params: { connection_id: connectionId } })
      const all = await until(5)
      expect(all.map((m) => m.external_id).sort(), logs.join('')).toEqual([
        'wamid.c0m0',
        'wamid.c0m1',
        'wamid.c1m0',
        'wamid.c1m1',
        'wamid.c1m2',
      ])
      // The record step runs after the last page: the history has arrived once `last_synced_at` is set, with no error (and the step's return crossed workerd's structured clone, invariant 7).
      let state = await syncState()
      for (let i = 0; i < 60 && state.last_synced_at === null; i++) {
        await new Promise((r) => setTimeout(r, 500))
        state = await syncState()
      }
      expect(state.last_synced_at, logs.join('')).not.toBeNull()
      expect(state.last_error_code).toBeNull()
      // The seeded connection's contact_creation is none and this test makes no contact: history capture created none (213.4).
      const contacts = (await (
        await mf.dispatchFetch('http://localhost/api/v1/contacts', { headers: { authorization: `Bearer ${boot.key}` } })
      ).json()) as { data: unknown[] }
      expect(contacts.data).toEqual([])
    } finally {
      await mf.dispose().catch(() => {})
    }
    expect(logs.join('')).not.toMatch(/\[connector\].*failed/)
    expect(logs.join('')).not.toContain(API_KEY)
  }, 240_000)
})
