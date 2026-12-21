// [[API1094]] groups 3 to 7 ([[API1087]] D17, D18, 1094.2 to 1094.5): the deploy reconciles the endpoints the automations name, before the automations; refuses what cannot work before any write; subscribes each
// inbound automation to its endpoints; never deletes an endpoint; and plans for a server that has no endpoints yet.
import { AUTOMATION_NAME_PATTERN } from '@vibase/api'
import { inbound } from '../../../../automation/src/inbound.js'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { makeReader } from './reader.js'
import { cleanupFolders, realFolder } from './real-kit.js'
import { INSTANCE_HELP } from '../main.js'
import { REQUIRED_SCOPES, ENDPOINT_SCOPES as KEY_ENDPOINT_SCOPES } from './session.js'
import { makeCombined } from './combined-kit.js'
import { runAutomations } from './command.js'
import {
  ALL_SCOPES,
  ENDPOINT_SCOPES,
  type AutomationWorld,
  type FakeEndpoint,
  intake,
  isWrite,
  lead,
  makeAutomations,
} from './test-kit.js'

afterEach(cleanup)
afterAll(cleanupFolders)

const deploy = (w: AutomationWorld, ...argv: string[]) => runAutomations(['deploy', '--yes', ...argv], w.deps)
const bodyOf = (w: AutomationWorld, action: string) => {
  const c = w.calls.find((x) => x.args[0] === 'inbound-endpoints' && x.args[1] === action)!
  return JSON.parse(c.args[c.args.indexOf('--data') + 1]!)
}
const endpointCalls = (w: AutomationWorld, ...actions: string[]) =>
  w.calls.filter((c) => c.tool === 'vibase' && c.args[0] === 'inbound-endpoints' && actions.includes(c.args[1]!))
const SECRET_OPS = ['secret', 'rotate-secret', 'set-secret']
const live = (over: Partial<FakeEndpoint> = {}): FakeEndpoint => ({
  id: '01900000-0000-7000-8000-0000000000aa',
  name: 'tally-demo',
  public_id: 'inb_liveliveliveliveliveliveli',
  scheme: 'integration',
  signature_header: null,
  signature_encoding: null,
  signature_prefix: null,
  event_id_header: null,
  event_id_field: 'eventId',
  integration: 'tally',
  secret: 'whsec_LIVESECRETVALUE',
  ...over,
})
const hmacEntry = {
  name: 'github',
  scheme: 'hmac' as const,
  signature_header: 'X-Hub-Signature-256',
  signature_encoding: 'hex' as const,
  signature_prefix: 'sha256=',
  event_id_header: 'X-GitHub-Delivery',
}
const liveHmac = (over: Partial<FakeEndpoint> = {}) =>
  live({
    name: 'github',
    scheme: 'hmac',
    signature_header: 'X-Hub-Signature-256',
    signature_encoding: 'hex',
    signature_prefix: 'sha256=',
    event_id_header: 'X-GitHub-Delivery',
    event_id_field: null,
    integration: null,
    ...over,
  })

describe('3. preflight refusals before any write (D17), a matrix', () => {
  const two = (a: Parameters<typeof intake>[1], b: Parameters<typeof intake>[1]) => [
    intake({ name: 'one' }, a!),
    intake({ name: 'two' }, b!),
  ]
  interface Case {
    name: string
    make: () => AutomationWorld
    says: RegExp[]
  }
  const CASES: Case[] = [
    {
      name: 'two files declare one name with another scheme',
      make: () => makeAutomations(two({ name: 'x', integration: 'tally' }, { name: 'x', scheme: 'none' })),
      says: [/endpoint x/, /automations\/one\.ts/, /automations\/two\.ts/, /differ|disagree/],
    },
    {
      name: 'two files declare one name with an event id in another place',
      make: () =>
        makeAutomations(
          two(
            { ...hmacEntry, name: 'x' },
            { ...hmacEntry, name: 'x', event_id_header: undefined, event_id_field: 'id' },
          ),
        ),
      says: [/endpoint x/, /automations\/one\.ts/, /automations\/two\.ts/],
    },
    {
      name: 'a reference to an endpoint nothing declares and the instance lacks',
      make: () => makeAutomations([intake({}, { name: 'ghost' })]),
      says: [/ghost/, /vibase inbound-endpoints create --name ghost/],
    },
    {
      name: 'a declaration by an integration no connector in the folder offers',
      make: () =>
        makeAutomations([intake({}, { name: 'x', integration: 'typeform' })], { fake: { integrations: ['tally'] } }),
      says: [/typeform/, /connectors\//, /verify/],
    },
  ]

  it.each(CASES)('$name: exit 2, nothing written', async ({ make, says }) => {
    const w = make()
    expect(await deploy(w)).toBe(2)
    for (const re of says) expect(w.err()).toMatch(re)
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.fake.endpoints.size).toBe(0)
    expect(w.fake.agents.size).toBe(0)
    expect(w.fake.webhooks.size).toBe(0)
  })

  it('a refusal under --dry-run is the same refusal and writes nothing', async () => {
    const w = makeAutomations([intake({}, { name: 'ghost' })])
    expect(await runAutomations(['deploy', '--dry-run'], w.deps)).toBe(2)
    expect(w.err()).toMatch(/vibase inbound-endpoints create --name ghost/)
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('a reference beside a declaration of the same name is accepted', async () => {
    const w = makeAutomations(two({ name: 'x', integration: 'tally' }, { name: 'x' }))
    expect(await deploy(w)).toBe(0)
    expect([...w.fake.endpoints.keys()]).toEqual(['x'])
  })

  it('a reference to a live endpoint no file declares is accepted, and the endpoint is left as it is', async () => {
    const w = makeAutomations([intake({}, { name: 'tally-demo' })], {
      fake: { endpoints: new Map([['tally-demo', live()]]) },
    })
    expect(await deploy(w)).toBe(0)
    expect(endpointCalls(w, 'create', 'update', 'delete')).toEqual([])
    expect(w.fake.webhooks.size).toBe(1)
  })
})

describe('4. reconcile (D17, 1094.3, 1094.4), a matrix over what differs', () => {
  it('creates a missing preset endpoint before the automation is touched, with the preset and no secret in any line', async () => {
    const w = makeAutomations([intake()])
    expect(await deploy(w)).toBe(0)
    expect(w.writes().indexOf('inbound-endpoints create')).toBeGreaterThanOrEqual(0)
    expect(w.writes().indexOf('inbound-endpoints create')).toBeLessThan(w.writes().indexOf('agents create'))
    expect(bodyOf(w, 'create')).toEqual({ name: 'tally-demo', integration: 'tally' })
    const out = `${w.out()}\n${w.err()}`
    // 1094.3: the plan says it will be created; the run's changed line prints the URL and the commands, never a secret.
    expect(w.out()).toMatch(/endpoint tally-demo: create/)
    const created = w.fake.endpoints.get('tally-demo')!
    expect(w.out()).toContain(`https://api.demo.invalid/in/${created.public_id}`)
    expect(w.out()).toContain('vibase inbound-endpoints get --name tally-demo')
    expect(w.out()).toContain('vibase inbound-endpoints secret --name tally-demo')
    for (const issued of w.fake.issued) expect(out).not.toContain(issued)
    expect(endpointCalls(w, ...SECRET_OPS)).toEqual([])
  })

  it('creates a generic declaration with exactly its fields', async () => {
    const w = makeAutomations([intake({}, hmacEntry)])
    expect(await deploy(w)).toBe(0)
    expect(bodyOf(w, 'create')).toEqual({
      name: 'github',
      scheme: 'hmac',
      signature_header: 'X-Hub-Signature-256',
      signature_encoding: 'hex',
      signature_prefix: 'sha256=',
      event_id_header: 'X-GitHub-Delivery',
    })
  })

  it.each([
    {
      name: 'a preset endpoint declared unsigned that is live signed',
      entry: { name: 'tally-demo', integration: 'tally', signed: false },
      liveEndpoint: live(),
      body: { integration: 'tally', signed: false },
      line: /signed true -> false/,
    },
    {
      name: 'a preset endpoint declared with another integration',
      entry: { name: 'tally-demo', integration: 'other' },
      liveEndpoint: live(),
      body: { integration: 'other', signed: true },
      line: /integration tally -> other/,
      integrations: ['tally', 'other'],
    },
    {
      name: 'a generic endpoint whose event id moved from a header to a field (not the scheme)',
      entry: { ...hmacEntry, event_id_header: undefined, event_id_field: 'data.id' },
      liveEndpoint: liveHmac(),
      body: {
        scheme: 'hmac',
        signature_header: 'X-Hub-Signature-256',
        signature_encoding: 'hex',
        signature_prefix: 'sha256=',
        event_id_header: null,
        event_id_field: 'data.id',
      },
      line: /event_id_header X-GitHub-Delivery -> none.*event_id_field none -> data\.id|event_id_field/,
    },
    {
      name: 'a generic declaration over a live integration endpoint (the code wins)',
      entry: { ...hmacEntry, name: 'tally-demo' },
      liveEndpoint: live(),
      body: {
        scheme: 'hmac',
        signature_header: 'X-Hub-Signature-256',
        signature_encoding: 'hex',
        signature_prefix: 'sha256=',
        event_id_header: 'X-GitHub-Delivery',
        event_id_field: null,
      },
      line: /integration tally -> none|scheme integration -> hmac/,
    },
  ])('updates $name: one update, the secret kept', async ({ entry, liveEndpoint, body, line, integrations }) => {
    const w = makeAutomations([intake({ name: 'a-hook' }, entry as never)], {
      fake: { endpoints: new Map([[liveEndpoint.name, liveEndpoint]]), integrations: integrations ?? ['tally'] },
    })
    const secretBefore = liveEndpoint.secret
    expect(await deploy(w, '--dry-run')).toBe(0)
    expect(w.out()).toMatch(new RegExp(`endpoint ${liveEndpoint.name}: update`))
    expect(w.out()).toMatch(line)
    expect(w.calls.filter(isWrite)).toEqual([])
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(endpointCalls(w, 'update')).toHaveLength(1)
    expect(endpointCalls(w, 'create', 'delete')).toEqual([])
    expect(bodyOf(w, 'update')).toEqual(body)
    expect(endpointCalls(w, ...SECRET_OPS)).toEqual([])
    const after = w.fake.endpoints.get(liveEndpoint.name)!
    expect(after.secret).toBe(secretBefore)
    expect(after.public_id).toBe(liveEndpoint.public_id)
  })

  it('a preset declaration matches by integration and signed-ness only, whatever the expanded fields hold', async () => {
    const w = makeAutomations([intake()], {
      fake: { endpoints: new Map([['tally-demo', live({ event_id_field: 'somethingElse' })]]) },
    })
    expect(await deploy(w)).toBe(0)
    expect(endpointCalls(w, 'create', 'update')).toEqual([])
  })

  it('a generic declaration matches with omitted fields as null, and says no change on a second run', async () => {
    const w = makeAutomations([intake({}, { name: 'hook', scheme: 'none' })], {
      fake: {
        endpoints: new Map([
          ['hook', live({ name: 'hook', scheme: 'none', integration: null, event_id_field: null, secret: null })],
        ]),
      },
    })
    expect(await deploy(w)).toBe(0)
    expect(endpointCalls(w, 'create', 'update')).toEqual([])
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([])
    expect(w.out()).toContain('nothing to do')
    expect(w.out()).toContain('endpoint hook: no change')
  })

  it('a live endpoint no file names gets no line and no call', async () => {
    const stray = live({ name: 'stray', integration: null, scheme: 'none', secret: null })
    const w = makeAutomations([intake()], { fake: { endpoints: new Map([['stray', stray]]) } })
    expect(await deploy(w)).toBe(0)
    expect(w.out()).not.toContain('stray')
    expect(w.calls.some((c) => c.args.includes('stray'))).toBe(false)
    expect(w.fake.endpoints.has('stray')).toBe(true)
  })

  it('--dry-run writes nothing and prints the endpoint line', async () => {
    const w = makeAutomations([intake()])
    expect(await runAutomations(['deploy', '--dry-run'], w.deps)).toBe(0)
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.out()).toMatch(/endpoint tally-demo: create/)
    expect(w.fake.endpoints.size).toBe(0)
  })
})

describe('5. the subscription (D18)', () => {
  const hookOf = (w: AutomationWorld) => [...w.fake.webhooks.values()].find((h) => !h.deleted)!

  it('is inbound_webhook.received with where.endpoint naming the endpoint, the automation’s own where kept beside it', async () => {
    const w = makeAutomations([intake({ where: { verified: ['eq.true'] } })])
    expect(await deploy(w)).toBe(0)
    expect(hookOf(w).event_types).toEqual(['inbound_webhook.received'])
    expect(hookOf(w).where).toEqual({ endpoint: ['eq.tally-demo'], verified: ['eq.true'] })
  })

  it('names several endpoints as one in.(…) condition, sorted', async () => {
    const w = makeAutomations([
      intake({}, { name: 'b-hook', integration: 'tally' }, { name: 'a-hook', scheme: 'none' }),
    ])
    expect(await deploy(w)).toBe(0)
    expect(hookOf(w).where).toEqual({ endpoint: ['in.(a-hook,b-hook)'] })
  })

  it('a change of the names updates the subscription and says where endpoint changed', async () => {
    const w = makeAutomations([intake({}, { name: 'a-hook', scheme: 'none' })])
    expect(await deploy(w)).toBe(0)
    w.reset()
    w.declarations = [intake({}, { name: 'a-hook', scheme: 'none' }, { name: 'b-hook', scheme: 'none' })]
    expect(await deploy(w)).toBe(0)
    expect(w.writes().filter((l) => l.startsWith('webhooks'))).toEqual([`webhooks update ${hookOf(w).id}`])
    expect(hookOf(w).where).toEqual({ endpoint: ['in.(a-hook,b-hook)'] })
    expect(w.out()).toMatch(/where ~endpoint: eq\.a-hook -> in\.\(a-hook,b-hook\)/)
  })

  it('an unchanged inbound automation is no change on a second run', async () => {
    const w = makeAutomations([intake()])
    expect(await deploy(w)).toBe(0)
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([])
  })
})

describe('6. the URL survives (milestone Pass)', () => {
  it('a redeploy, a renamed file and a pruned file keep the endpoint: same id, public id and secret, never deleted', async () => {
    const w = makeAutomations([intake()])
    expect(await deploy(w)).toBe(0)
    const before = { ...w.fake.endpoints.get('tally-demo')! }
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([])
    // The file is renamed: another automation name, the same endpoint.
    w.declarations = [intake({ name: 'tally-intake' })]
    expect(await deploy(w, '--prune')).toBe(0)
    expect(endpointCalls(w, 'create', 'update', 'delete')).toEqual([])
    expect(w.out()).toContain('endpoint tally-demo: no change')
    // The file is removed.
    w.declarations = []
    expect(await deploy(w, '--prune')).toBe(0)
    expect(endpointCalls(w, 'delete')).toEqual([])
    expect(w.fake.endpoints.get('tally-demo')).toEqual(before)
  })
})

describe('7. old servers and scopes (1094.2, 1094.5)', () => {
  it('a key without the endpoint scopes is refused when the folder names an endpoint, naming the scopes and upgrade', async () => {
    const w = makeAutomations([intake()], { fake: { scopes: [...ALL_SCOPES] } })
    expect(await deploy(w)).toBe(2)
    expect(w.err()).toMatch(/inbound_endpoints:read/)
    expect(w.err()).toMatch(/inbound_endpoints:write/)
    expect(w.err()).toMatch(/vibase-server upgrade/)
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('the same key is fine for a folder that names no endpoint', async () => {
    const w = makeAutomations([lead()], { fake: { scopes: [...ALL_SCOPES] } })
    expect(await deploy(w)).toBe(0)
  })

  it('a key with only one of the two endpoint scopes is refused naming the missing one', async () => {
    const w = makeAutomations([intake()], { fake: { scopes: [...ALL_SCOPES, ENDPOINT_SCOPES[0]!] } })
    expect(await deploy(w)).toBe(2)
    expect(w.err()).toMatch(/lacks inbound_endpoints:write/)
  })

  it('automations deploy alone against a server with no endpoints is refused, nothing written', async () => {
    const w = makeAutomations([intake()], { fake: { noEndpoints: true } })
    expect(await deploy(w)).toBe(2)
    expect(w.err()).toMatch(/inbound endpoints/)
    expect(w.err()).toMatch(/vibase-server upgrade/)
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('upgrade onto such a server plans every declared endpoint as created, and makes it after the server deploy', async () => {
    const c = await makeCombined([intake()], { fake: { noEndpoints: true, scopes: [...ALL_SCOPES] }, keysDue: true })
    expect(await c.upgrade('--dry-run')).toBe(0)
    expect(c.out()).toMatch(/endpoint tally-demo: create/)
    expect(c.writes()).toEqual([])
    c.reset()
    c.trace.length = 0
    const code = await c.upgrade('--yes')
    expect(code, c.err()).toBe(0)
    const created = c.trace.indexOf('auto inbound-endpoints create')
    expect(created).toBeGreaterThan(c.trace.indexOf('server-deploy'))
    expect(created).toBeLessThan(c.trace.indexOf('auto agents create'))
    expect(c.fake.endpoints.has('tally-demo')).toBe(true)
  })

  it('upgrade onto such a server still refuses a reference no file declares, before the migrations', async () => {
    const c = await makeCombined([intake({}, { name: 'ghost' })], {
      fake: { noEndpoints: true, scopes: [...ALL_SCOPES] },
      keysDue: true,
    })
    expect(await c.upgrade('--yes')).toBe(2)
    expect(c.err()).toMatch(/vibase inbound-endpoints create --name ghost/)
    expect(c.trace.filter((t) => t !== 'health')).toEqual([])
    expect(c.writes()).toEqual([])
  })
})

describe('the deploy key’s scopes in the help text and the constants (1094.2, closes 1095.29)', () => {
  it('REQUIRED_SCOPES keeps the four and the endpoint scopes are the two more', () => {
    expect(REQUIRED_SCOPES).toEqual(['agents:read', 'agents:write', 'webhooks:read', 'webhooks:write'])
    expect(KEY_ENDPOINT_SCOPES).toEqual(ENDPOINT_SCOPES)
  })
  it('the deploy command’s help names all six scopes', () => {
    for (const scope of [...REQUIRED_SCOPES, ...KEY_ENDPOINT_SCOPES]) expect(INSTANCE_HELP).toContain(scope)
  })
  it('the automation package’s endpoint name pattern is the server’s', () => {
    for (const name of ['a', 'tally-demo', `a${'b'.repeat(39)}`, 'A', '1a', 'a_b', `a${'b'.repeat(40)}`]) {
      const accepted = (() => {
        try {
          inbound(name)
          return true
        } catch {
          return false
        }
      })()
      expect(accepted, name).toBe(AUTOMATION_NAME_PATTERN.test(name))
    }
  })
})

describe('the real reader reads an inbound automation file (D2)', () => {
  it('answers on as the one event type and inbound as the entries the file wrote, from a bundled file', async () => {
    const f = realFolder({
      'tally-demo.ts': `import { Automation, defineAutomation, inbound, hmac, eventId } from '@vibase/automation'
const automation = defineAutomation({
  on: [inbound('tally-demo', { integration: 'tally' }), inbound('github', { verify: hmac({ header: 'X-Sig', encoding: 'hex' }), eventId: eventId({ field: 'id' }) })],
  scopes: ['events:read', 'inbound_webhooks:read'],
})
export default automation
export class TallyDemo extends Automation<typeof automation> {}
`,
    })
    const got = await makeReader(f.deps).declarations(f.dir, [])
    expect(got.declarations).toEqual([
      {
        name: 'tally-demo',
        on: ['inbound_webhook.received'],
        scopes: ['events:read', 'inbound_webhooks:read'],
        inbound: [
          { name: 'tally-demo', integration: 'tally' },
          {
            name: 'github',
            scheme: 'hmac',
            signature_header: 'X-Sig',
            signature_encoding: 'hex',
            event_id_field: 'id',
          },
        ],
      },
    ])
  })

  it('refuses a default export whose inbound is not a list of entries, naming the field', async () => {
    const f = realFolder({
      'odd.ts': `import { WorkflowEntrypoint } from 'cloudflare:workers'
export default { kind: 'vibase.automation', version: 1, on: ['inbound_webhook.received'], scopes: ['events:read'], inbound: 'tally' }
export class Odd extends WorkflowEntrypoint {}
`,
    })
    await expect(makeReader(f.deps).declarations(f.dir, [])).rejects.toThrow(
      /inbound must be a list of inbound\(\) entries/,
    )
  })
})
