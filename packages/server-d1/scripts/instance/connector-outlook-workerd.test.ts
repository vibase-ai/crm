// CHN1132 group 9 ([[CHN211]] D17 to D20): `@vibase/connector-outlook` in the real bundle, once. The package composed through the real path (`prepareWorker`, the generated entry, `core.js`, a folder holding `connectors/outlook.ts`) and run in
// Miniflare on migrated and bootstrapped databases, against a fake Microsoft with a mailbox (never the real one): both Workflows are bound under `vb-outlook-sync-<env>` and `vb-outlook-maintain-<env>`, Graph's validation handshake is answered
// by the real Worker, a notification carrying the connection's `client_state` starts a `sync` that captures the mailbox, and the scheduled quarter-hour starts the tick's `sync`.
// `connections.create` and the OAuth callback are proven elsewhere (CHN1131 group 9), so the connection is seeded as the connect unit writes it and its credential sealed as core seals it.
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
import {
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  createFakeMicrosoft,
} from '../../../connector-outlook/src/fake-microsoft.js'
import { createFakeMailbox } from '../../../connector-outlook/src/fake-mailbox.js'
import { notificationItem } from '../../../connector-outlook/src/fixtures.js'
import { ANN, CLIENT_STATE, message } from '../../../connector-outlook/src/rig.js'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { buildRealCorePackage, REAL_VERSION, realCoreDeps } from './real-core-kit.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'
import { addConnector } from './test-kit.js'
import { prepareWorker } from './worker-build.js'

const AGENT_SCOPES = ['messages:read', 'contacts:read', 'contacts:write', 'schema:read']
const KEY_BYTES = new Uint8Array(32).fill(7)
const SOURCE = fileURLToPath(new URL('../../../connector-outlook/src/index.ts', import.meta.url))

let pkg: string
const dirs: string[] = []
beforeAll(() => {
  pkg = buildRealCorePackage()
}, 180_000)
afterAll(() => {
  for (const d of [pkg, ...dirs]) rmSync(d, { recursive: true, force: true })
})

/** The package as an operator installs it: in the folder's node_modules (a re-export of the repo's source here) and the one-line connector file. */
function addOutlook(dir: string): void {
  addConnector(dir, REAL_VERSION, 'outlook', "export { default } from '@vibase/connector-outlook'\n")
  const pkgDir = join(dir, 'node_modules', '@vibase', 'connector-outlook')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@vibase/connector-outlook', version: REAL_VERSION, type: 'module', main: 'index.ts' }),
  )
  writeFileSync(join(pkgDir, 'index.ts'), `export { default } from ${JSON.stringify(SOURCE)}\n`)
}

describe('CHN1132 group 9: connector-outlook in the real bundle', () => {
  it('binds both Workflows, answers Graph’s validation, a notification starts a sync that captures the mailbox, and the scheduled quarter-hour starts the tick’s sync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1132-folder-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
    addOutlook(dir)
    const prepared = prepareWorker(realCoreDeps(pkg, dir), dir)
    expect(prepared.connectors).toEqual(['outlook'])
    const config = (
      generateConfig as (...a: unknown[]) => { workflows: Array<{ binding: string; name: string; class_name: string }> }
    )(
      { compatibility_date: '2026-07-30' },
      parseSettings(JSON.stringify(validSettings()), '/s.json'),
      { worker: 'w.js', assets: 'a', migrations: 'm', controlMigrations: 'c' },
      {},
      (prepared as unknown as { workflows: unknown[] }).workflows,
    )
    const mine = config.workflows.filter((w) => w.binding.startsWith('CONNECTOR_OUTLOOK_'))
    expect(mine.map((w) => w.name.replace(/-[^-]+$/, '')).sort()).toEqual(['vb-outlook-maintain', 'vb-outlook-sync'])
    const bindings = Object.fromEntries(
      config.workflows.map((w) => [w.binding, { name: `chn1132-${w.binding.toLowerCase()}`, className: w.class_name }]),
    )

    const ms = createFakeMicrosoft()
    const mailbox = createFakeMailbox(ms)
    const refreshToken = ms.issueRefreshToken(ANN)
    const root = mkdtempSync(join(tmpdir(), 'chn1132-mf-'))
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
      d1Databases: { DB: 'chn1132-db', CONTROL_DB: 'chn1132-control' },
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
      // The fake Microsoft is the only network the Worker has.
      outboundService: (request: Request) => ms.fetch(request),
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
      const iv = () => crypto.getRandomValues(new Uint8Array(12))
      const secret = await sealSetting(KEY_BYTES, 1, FAKE_CLIENT_SECRET, iv())
      await control
        .prepare(
          'insert into connector_settings (connector, name, value, secret, key_version, updated_at, updated_by) values (?, ?, ?, 0, null, ?, ?)',
        )
        .bind('microsoft', 'client_id', FAKE_CLIENT_ID, at, boot.userId)
        .run()
      await control
        .prepare(
          'insert into connector_settings (connector, name, value, secret, key_version, updated_at, updated_by) values (?, ?, ?, 1, ?, ?, ?)',
        )
        .bind('microsoft', 'client_secret', secret.value, secret.keyVersion, at, boot.userId)
        .run()

      const [identityId, connectionId, credentialId] = [
        '0190b2c4-0000-7000-8000-00000000e001',
        '0190b2c4-0000-7000-8000-00000000e002',
        '0190b2c4-0000-7000-8000-00000000e003',
      ]
      await d1.batch([
        d1.prepare("insert or ignore into connection_providers (provider) values ('microsoft')"),
        d1
          .prepare(
            "insert into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'email', 'ann@contoso.com', 1, ?, ?, ?)",
          )
          .bind(identityId, boot.userId, at, at),
        d1
          .prepare(
            "insert into connections (id, provider, connector, capabilities, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at, exclude_group_addresses, exclude_personal_domains, contact_creation) values (?, 'microsoft', 'outlook', '[\"capture\",\"send\"]', ?, ?, ?, 'active', '[]', ?, ?, ?, ?, 1, 1, 'sent')",
          )
          .bind(connectionId, identityId, boot.userId, ANN.id, at, boot.userId, at, at),
      ])
      const sealedCredential = await sealSetting(
        KEY_BYTES,
        1,
        JSON.stringify({
          refresh_token: refreshToken,
          client_state: CLIENT_STATE,
          notification_url: 'https://api.example.test/connectors/microsoft/notifications',
          refreshed_at: new Date().toISOString(),
        }),
        iv(),
      )
      await control
        .prepare(
          'insert into connection_credentials (id, connection_id, sealed, key_version, created_by, created_at) values (?, ?, ?, ?, ?, ?)',
        )
        .bind(credentialId, connectionId, sealedCredential.value, sealedCredential.keyVersion, boot.userId, at)
        .run()

      const hit = (path: string, body?: unknown) =>
        mf.dispatchFetch(`http://localhost${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }) as unknown as Promise<Response>
      const messages = async () =>
        (
          (await (
            await mf.dispatchFetch('http://localhost/api/v1/messages', {
              headers: { authorization: `Bearer ${boot.key}` },
            })
          ).json()) as { data: Array<{ channel: string; external_id: string }> }
        ).data
      const until = async (n: number) => {
        let got = await messages()
        for (let i = 0; i < 80 && got.length < n; i++) {
          await new Promise((r) => setTimeout(r, 500))
          got = await messages()
        }
        return got
      }

      // Graph's handshake, through the real Worker: 200 text/plain with the decoded token, on either URL.
      for (const path of ['notifications', 'lifecycle']) {
        const validated = await hit(
          `/connectors/microsoft/${path}?connection=${connectionId}&validationToken=Validation%3A+it+works`,
        )
        expect(validated.status).toBe(200)
        expect(validated.headers.get('content-type')).toMatch(/^text\/plain/)
        expect(await validated.text()).toBe('Validation: it works')
      }

      // A notification carrying the connection's client_state starts a sync, which reads the mailbox through Graph and captures it.
      const first = [message({ id: 'W1' }), message({ id: 'W2' })]
      for (const m of first) mailbox.add(ANN.id, 'inbox', m)
      const notified = await hit(`/connectors/microsoft/notifications?connection=${connectionId}`, {
        value: [notificationItem({ subscriptionId: 'sub-1', clientState: CLIENT_STATE })],
      })
      expect(notified.status, logs.join('')).toBe(202)
      const got = await until(2)
      expect(
        got.map((m) => m.channel),
        logs.join(''),
      ).toEqual(['email', 'email'])
      expect(got.map((m) => m.external_id).sort()).toEqual(first.map((m) => m.internetMessageId!.slice(1, -1)).sort())

      // The scheduled quarter-hour: the tick starts a sync, which reads the folder's delta link and captures what is new.
      mailbox.add(ANN.id, 'inbox', message({ id: 'W3' }))
      const worker = await mf.getWorker()
      await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date(Date.UTC(2026, 11, 18, 10, 15, 0)) })
      const all = await until(3)
      expect(all, logs.join('')).toHaveLength(3)
    } finally {
      await mf.dispose().catch(() => {})
    }
    expect(logs.join('')).not.toMatch(/\[connector\].*failed/)
    expect(logs.join('')).not.toContain(CLIENT_STATE)
    expect(logs.join('')).not.toContain(refreshToken)
  }, 240_000)
})
