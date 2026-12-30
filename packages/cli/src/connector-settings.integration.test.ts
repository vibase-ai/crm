import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { composeD1Worker } from '@vibase/server-d1/compose'
import { bootstrapD1 } from '@vibase/server-d1/bootstrap'
import {
  AUTH_BASE,
  AUTH_SECRET,
  authKit,
  openControlDb,
  openWorkerPair,
  seedMembership,
  seedPrincipal,
  type WorkerPair,
} from '@vibase/server-d1/test'
import { rig } from './test/harness.js'

// [[API1146]] group 7: `vibase connector-settings` is derived from the registry's operations; here it runs against the real Worker (`better-auth`, with the control-plane database): a read-scoped agent lists and gets, is refused
// an update, and the owner (a real device-flow login) updates with the body on stdin so a secret is never on a command line.
let w: WorkerPair
let key: string
let n = 0
const id = () => `0190b2c4-0000-7000-8000-${String(++n).padStart(12, '0')}`
const rigs: ReturnType<typeof rig>[] = []
const acme = {
  id: 'acme-mail',
  provider: {
    id: 'acme',
    settings: [
      { name: 'api_key', secret: true, required: true },
      { name: 'region', required: true },
    ],
  },
  channels: ['email'],
  capabilities: ['capture'],
}
const SECRET = 'sk-cli-PLAINTEXT-123'
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())
afterEach(() => {
  while (rigs.length) rigs.pop()!.dispose()
})
beforeEach(async () => {
  await w.reset()
  const b = await bootstrapD1(
    w.d1,
    {
      organizationName: 'Acme',
      authProvider: 'better-auth',
      authOrgId: 'better-auth',
      publicBaseUrl: AUTH_BASE,
      agentName: 'reader',
      scopes: ['connector_settings:read'],
    },
    { control: openControlDb(w.control) },
  )
  key = b.key
})

function cli() {
  const worker = composeD1Worker(
    {
      DB: w.d1,
      CONTROL_DB: w.control,
      AUTH_PROVIDER: 'better-auth',
      AUTH_SECRET,
      PUBLIC_BASE_URL: AUTH_BASE,
      CREDENTIALS_KEY: Buffer.from(new Uint8Array(32).fill(11)).toString('base64'),
    } as never,
    { connectors: [acme] } as never,
  )
  let userCode = ''
  const r = rig({
    fetch: async (req) => {
      const res = await worker.fetch(req)
      if (new URL(req.url).pathname === '/auth/device/code') userCode = ((await res.clone().json()) as any).user_code
      return res
    },
  })
  rigs.push(r)
  const page = (path: string, cookie: string, body?: unknown) =>
    worker.fetch(
      new Request(AUTH_BASE + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          origin: AUTH_BASE,
          'cf-connecting-ip': `198.51.100.${(++n % 200) + 1}`,
          cookie,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
  const login = async (cookie: string) => {
    let approved = false
    return r.run(['login', '--server', AUTH_BASE], {
      sleep: async () => {
        if (approved) return
        approved = true
        expect((await page(`/auth/device?user_code=${userCode}`, cookie)).status).toBe(200)
        expect((await page('/auth/device/approve', cookie, { userCode })).status).toBe(200)
      },
    })
  }
  return { r, login }
}

it('a read-scoped agent lists and gets through the derived commands, and is refused an update naming the scope', async () => {
  const c = cli()
  expect((await c.r.run(['login', '--api-key', '--server', AUTH_BASE], { stdin: key + '\n' })).code).toBe(0)
  const list = await c.r.run(['connector-settings', 'list'])
  expect([list.code, list.stderr]).toEqual([0, ''])
  const body = JSON.parse(list.stdout)
  expect(body.data.map((e: any) => [e.provider, e.connectors, e.configured])).toEqual([
    ['gmail', ['gmail'], false],
    ['acme', ['acme-mail'], false],
  ])
  const one = await c.r.run(['connector-settings', 'get', 'acme'])
  expect(one.code, one.stderr).toBe(0)
  expect(JSON.parse(one.stdout).settings.map((s: any) => s.name)).toEqual(['api_key', 'region'])
  // [[API1147]] D10: Gmail is a provider of the same commands; its delete derives --confirm-reconnect from the query.
  const gmail = await c.r.run(['connector-settings', 'get', 'gmail'])
  expect(gmail.code, gmail.stderr).toBe(0)
  expect(Object.keys(JSON.parse(gmail.stdout).gmail).sort()).toEqual([
    'connections',
    'instance',
    'problems',
    'push',
    'push_endpoint',
    'usable',
  ])
  const deleteHelp = await c.r.run(['connector-settings', 'delete', '--help'])
  expect(deleteHelp.stdout).toContain('--confirm-reconnect')
  const help = await c.r.run(['connector-settings', '--help'])
  expect(help.stdout).toMatch(/list/)
  expect(help.stdout).toMatch(/update/)
  const refused = await c.r.run(['connector-settings', 'update', 'acme', '--data', '{"settings":{"region":"eu"}}'])
  expect(refused.code).toBe(1)
  expect(refused.stderr).toContain('connector_settings:write')
})

it('the owner signs in and updates with --data @- (the secret on stdin), then reads the entry back; nothing prints the secret', async () => {
  const kit = authKit(w.control)
  const { userId, cookie } = await kit.signUp(`owner-${++n}@x.test`)
  const uid = id()
  await seedPrincipal(w.d1, {
    id: uid,
    kind: 'user',
    email: `owner-${n}@x.test`,
    authProvider: 'better-auth',
    authSubject: userId,
  })
  await seedMembership(w.d1, { userId: uid, role: 'owner' })
  const c = cli()
  expect((await c.login(cookie)).code).toBe(0)
  const update = await c.r.run(['connector-settings', 'update', 'acme', '--data', '@-'], {
    stdin: JSON.stringify({ settings: { region: 'eu' }, secrets: { api_key: SECRET } }),
  })
  expect(update.code, update.stderr).toBe(0)
  const entry = JSON.parse(update.stdout)
  expect([entry.provider, entry.configured]).toEqual(['acme', true])
  expect(entry.settings.find((s: any) => s.name === 'api_key')).toEqual({
    name: 'api_key',
    secret: true,
    required: true,
    set: true,
    value: null,
  })
  const again = await c.r.run(['connector-settings', 'update', 'acme', '--data', '-'], {
    stdin: JSON.stringify({ settings: { region: 'us' } }),
  })
  expect(again.code, again.stderr).toBe(0)
  expect(JSON.parse(again.stdout).settings.find((s: any) => s.name === 'region').value).toBe('us')
  const back = await c.r.run(['connector-settings', 'get', 'acme'])
  expect(back.code, back.stderr).toBe(0)
  for (const out of [update.stdout, update.stderr, again.stdout, back.stdout, back.stderr])
    expect(out).not.toContain(SECRET)
  const del = await c.r.run(['connector-settings', 'delete', 'acme'])
  expect(del.code, del.stderr).toBe(0)
  expect(JSON.parse(del.stdout).configured).toBe(false)
})
