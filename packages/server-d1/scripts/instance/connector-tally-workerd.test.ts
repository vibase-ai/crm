// API1099 group 7 (D34, D33): `@vibase/connector-tally` in the real bundle. The package composed through the real path (`prepareWorker`, the generated entry, `core.js`, a folder holding `connectors/tally.ts`) and run in Miniflare, on migrated and
// bootstrapped databases: the deploy accepts a connector that only contributes presets, `schema.get` lists its integration, an endpoint of the `tally` integration verifies a delivery signed the way Tally signs (never a real Tally account), dedupes
// on `eventId`, refuses a forged signature, and `inbound_webhooks.capture` with nothing else turns the delivery into the form, its submitter and the answers.
import { createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openControlDb, type D1Like } from '@vibase/storage-d1'
import { applyControlMigrations, applyMigrations } from '@vibase/storage-d1/test'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { InstanceRefusal } from './types.js'
import { addConnector } from './test-kit.js'
import { buildRealCorePackage, REAL_VERSION, realCoreDeps } from './real-core-kit.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'
import { prepareWorker } from './worker-build.js'

/** What an agent may hold for this path: the endpoints and the receipts it reads and captures, and the CRM reads that show the result. */
const AGENT_SCOPES = [
  'inbound_endpoints:read',
  'inbound_endpoints:write',
  'inbound_webhooks:read',
  'inbound_webhooks:read_metadata',
  'inbound_webhooks:write',
  'contacts:read',
  'messages:read',
  'schema:read',
]

let pkg: string
const dirs: string[] = []
beforeAll(() => {
  pkg = buildRealCorePackage()
}, 180_000)
afterAll(() => {
  for (const d of [pkg, ...dirs]) rmSync(d, { recursive: true, force: true })
})

const TALLY_SOURCE = fileURLToPath(new URL('../../../connector-tally/src/index.ts', import.meta.url))
/** Tally's own example event (tally.so/help/webhooks) as Tally sends it: the raw bytes, which are not what JSON.stringify writes back. */
const RAW = readFileSync(
  fileURLToPath(new URL('../../../connector-tally/test/fixtures/form-response.json', import.meta.url)),
  'utf8',
)
const SECRET = 'tally-signing-secret-for-the-test'
const sign = (body: string, secret = SECRET) => createHmac('sha256', secret).update(body).digest('base64')

const OTHER = `import { defineConnector, defineProvider } from '@vibase/connector'
export default defineConnector({ id: 'other', provider: defineProvider({ id: 'other' }), channels: ['email'], capabilities: ['capture'], connect: async () => undefined, inject: async () => undefined })
`

/** The package as an operator installs it: in the folder's node_modules (a re-export of the repo's source here) and the one-line connector file. */
function addTally(dir: string): void {
  addConnector(dir, REAL_VERSION, 'tally', "export { default } from '@vibase/connector-tally'\n")
  const pkgDir = join(dir, 'node_modules', '@vibase', 'connector-tally')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@vibase/connector-tally', version: REAL_VERSION, type: 'module', main: 'index.ts' }),
  )
  writeFileSync(join(pkgDir, 'index.ts'), `export { default } from ${JSON.stringify(TALLY_SOURCE)}\n`)
}

function tallyFolder(withTally: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'api1099-folder-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
  if (withTally) addTally(dir)
  else {
    // The kit alone, as an operator who has not installed Tally holds it, with one unrelated connector file for the deploy to read.
    addConnector(dir, REAL_VERSION, 'other', OTHER)
  }
  return dir
}

async function runWorker<T>(bundle: string, body: (mf: Miniflare, d1: D1Like, boot: { key: string }) => Promise<T>) {
  const root = mkdtempSync(join(tmpdir(), 'api1099-mf-'))
  dirs.push(root)
  const logs: string[] = []
  const mf = new Miniflare({
    port: 0,
    modules: [
      { type: 'ESModule', path: join(root, 'worker.js'), contents: readFileSync(bundle, 'utf8') },
      { type: 'Text', path: join(root, 'vibase.schema.json'), contents: EMPTY_SCHEMA_FILE },
    ],
    modulesRoot: root,
    compatibilityDate: '2026-07-30',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    d1Databases: { DB: 'api1099-db', CONTROL_DB: 'api1099-control' },
    d1Persist: join(root, 'd1'),
    r2Buckets: ['BODIES'],
    r2Persist: false,
    workflows: {
      GMAIL_SYNC: { name: 'api1099-gmail', className: 'GmailSyncWorkflow' },
      JOBS: { name: 'api1099-jobs', className: 'JobWorkflow' },
    },
    workflowsPersist: false,
    bindings: {
      AUTH_PROVIDER: '',
      PUBLIC_BASE_URL: 'https://api.example.test',
      VERSION: '0.0.0',
      COMMIT: 'abc',
      // The key the inbound endpoints' secrets are sealed with (base64 of 32 bytes), as a deployment sets it.
      CREDENTIALS_KEY: Buffer.alloc(32, 7).toString('base64'),
    },
    handleRuntimeStdio: (stdout: Readable, stderr: Readable) => {
      stdout.on('data', (d: Buffer) => logs.push(String(d)))
      stderr.on('data', (d: Buffer) => logs.push(String(d)))
    },
    outboundService: () => new Response('no network', { status: 502 }),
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
    return { result: await body(mf, d1, boot), logs }
  } finally {
    await mf.dispose().catch(() => {})
  }
}

const api = (mf: Miniflare, key: string) => async (method: string, path: string, body?: unknown) => {
  const res = (await mf.dispatchFetch(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })) as unknown as Response
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
/** A delivery as Tally makes it: the raw bytes at the endpoint's URL, signed or not, with no credential of ours. */
const deliver = async (mf: Miniflare, publicId: string, body: string, headers: Record<string, string>) => {
  const res = (await mf.dispatchFetch(`http://localhost/in/${publicId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'Tally Webhooks', ...headers },
    body,
  })) as unknown as Response
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

describe('API1099 group 7: connector-tally in the real bundle', () => {
  it('the deploy accepts the preset-only folder; the schema lists tally; a signed delivery is received once, forgeries are refused and capture makes the form', async () => {
    const dir = tallyFolder(true)
    const prepared = prepareWorker(realCoreDeps(pkg, dir), dir)
    expect(prepared.connectors).toEqual(['tally'])

    const { result, logs } = await runWorker(prepared.bundle, async (mf, d1, boot) => {
      const call = api(mf, boot.key)

      // schema.get: the connector with no channel or capability, and its one integration.
      const schema = await call('GET', '/meta/v1/schema')
      expect(schema.status).toBe(200)
      expect(schema.body.connectors).toEqual([
        {
          id: 'tally',
          address_kind: 'email',
          connect: 'direct',
          syncable: false,
          provider: 'tally',
          channels: [],
          capabilities: [],
          injects: [],
          integrations: [{ name: 'tally', verify: 'callback', unsigned: true, normalizes: true }],
        },
      ])

      // An endpoint made from the preset: scheme integration, the event id read from `eventId`; the secret is the one Tally was given.
      const created = await call('POST', '/meta/v1/inbound-endpoints', { name: 'tally-contact', integration: 'tally' })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      expect(created.body).toMatchObject({ integration: 'tally', scheme: 'integration', event_id_field: 'eventId' })
      const publicId = created.body.public_id as string
      const set = await call('POST', '/meta/v1/inbound-endpoints/one/set-secret?name=tally-contact', { secret: SECRET })
      expect(set.status, JSON.stringify(set.body)).toBe(200)

      // A signature that is not Tally's, and a delivery with no signature, are refused and leave no receipt.
      const forged = await deliver(mf, publicId, RAW, { 'tally-signature': sign(RAW, 'another-secret') })
      expect(forged.status).toBe(401)
      expect(forged.body.error.code).toBe('invalid_signature')
      expect((await deliver(mf, publicId, RAW, {})).status).toBe(401)
      const none = (await d1.prepare('select count(*) as n from inbound_webhooks').first()) as { n: number }
      expect(none.n).toBe(0)

      // The signed delivery: 202, a receipt recorded verified.
      const first = await deliver(mf, publicId, RAW, { 'tally-signature': sign(RAW) })
      expect(first.status, JSON.stringify(first.body)).toBe(202)
      const receiptId = first.body.id as string
      const receipt = await call('GET', `/api/v1/inbound-webhooks/${receiptId}`)
      expect(receipt.status).toBe(200)
      expect(receipt.body).toMatchObject({ id: receiptId, verified: true })

      // The same eventId again: a duplicate, no second receipt.
      const again = await deliver(mf, publicId, RAW, { 'tally-signature': sign(RAW) })
      expect(again.status).toBe(200)
      expect(again.body).toEqual({ duplicate: true })
      const count = (await d1.prepare('select count(*) as n from inbound_webhooks').first()) as { n: number }
      expect(count.n).toBe(1)

      // Capture with nothing else: the form is named by Tally's form name, the submitter is the first email, the answers are the labelled fields.
      const captured = await call('POST', `/api/v1/inbound-webhooks/${receiptId}/capture`, {})
      expect(captured.status, JSON.stringify(captured.body)).toBe(200)
      const form = (await d1.prepare('select name from forms').first()) as { name: string }
      expect(form.name).toBe('Webhook payload')
      const contacts = (await d1.prepare('select count(*) as n from contacts').first()) as { n: number }
      expect(contacts.n).toBe(1)
      const identity = (await d1.prepare("select value from identities where kind = 'email'").first()) as {
        value: string
      }
      expect(identity.value).toBe('alice@example.com')
      const content = await call('GET', `/api/v1/messages/${captured.body.message_id}/content`)
      expect(content.status, JSON.stringify(content.body)).toBe(200)
      expect(content.body.content).toContain('**Multiple choice:** In progress')
      expect(content.body.content).toContain('**Text:** Hello')

      // An endpoint created unsigned stores `none` and takes the unsigned fixture, recorded unverified.
      const open = await call('POST', '/meta/v1/inbound-endpoints', {
        name: 'tally-open',
        integration: 'tally',
        signed: false,
      })
      expect(open.status, JSON.stringify(open.body)).toBe(201)
      expect(open.body).toMatchObject({ integration: 'tally', scheme: 'none' })
      const unsigned = await deliver(mf, open.body.public_id, RAW.replace('a4cb511e', 'b5dc622f'), {})
      expect(unsigned.status, JSON.stringify(unsigned.body)).toBe(202)
      const unverified = await call('GET', `/api/v1/inbound-webhooks/${unsigned.body.id}`)
      expect(unverified.body).toMatchObject({ verified: false })
      return 'ok'
    })
    expect(result).toBe('ok')
    expect(logs.join('')).not.toMatch(/connector_failed|\[connector\].*failed/)
  }, 240_000)

  it('the folder without connectors/tally.ts: creating an endpoint of the tally integration is 400 integration_unknown', async () => {
    const dir = tallyFolder(false)
    const prepared = prepareWorker(realCoreDeps(pkg, dir), dir)
    expect(prepared.connectors).toEqual(['other'])
    await runWorker(prepared.bundle, async (mf, _d1, boot) => {
      const created = await api(mf, boot.key)('POST', '/meta/v1/inbound-endpoints', {
        name: 'tally-contact',
        integration: 'tally',
      })
      expect(created.status).toBe(400)
      expect(created.body.error.code).toBe('integration_unknown')
    })
  }, 240_000)

  it('the deploy refuses a connector that declares neither connect nor presets, naming the file', () => {
    const dir = tallyFolder(false)
    mkdirSync(join(dir, 'connectors'), { recursive: true })
    writeFileSync(
      join(dir, 'connectors', 'hollow.ts'),
      "export default { kind: 'vibase.connector', version: 1, id: 'hollow', provider: { kind: 'vibase.provider', version: 1, id: 'hollow' } }\n",
    )
    expect.assertions(2)
    try {
      prepareWorker(realCoreDeps(pkg, dir), dir)
    } catch (e) {
      expect(e).toBeInstanceOf(InstanceRefusal)
      expect((e as InstanceRefusal).message).toMatch(
        /connectors\/hollow\.ts: .*neither a connect handler nor any inbound/,
      )
    }
  }, 120_000)
})
