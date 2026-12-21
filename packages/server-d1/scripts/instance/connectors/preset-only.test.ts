// API1099 group 2 (D33's deploy half): the reader over real preset-only connector files, written with `defineConnector` and read by the real child. The duplicate pair is refused through `prepareWorker`, the one function every upload path
// (deploy, upgrade, redeploy) calls, before any composed bundle is configured.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { realDeps } from '../main.js'
import { InstanceRefusal } from '../types.js'
import { prepareWorker } from '../worker-build.js'
import { readConnectors } from './reader.js'

const SERVER = fileURLToPath(new URL('../../..', import.meta.url))
const KIT = fileURLToPath(new URL('../../../../connector', import.meta.url))
const V = (JSON.parse(readFileSync(join(SERVER, 'package.json'), 'utf8')) as { version: string }).version
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const presetOnly = (
  id: string,
  integrations: string[],
  extra = '',
) => `import { defineConnector, defineProvider } from '@vibase/connector'
const provider = defineProvider({ id: '${id}' })
export default defineConnector({
  id: '${id}',
  provider,
  inbound: {
${integrations.map((n, i) => `    '${n}': ${i === 0 ? `{ verify: { scheme: 'hmac', signature_header: 'x-sig', signature_encoding: 'hex' } }` : `{ verify: async () => true, unsigned: true }`},`).join('\n')}
  },${extra}
})
`

function folder(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'api1099-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
  mkdirSync(join(dir, 'node_modules', '@vibase'), { recursive: true })
  symlinkSync(KIT, join(dir, 'node_modules', '@vibase', 'connector'), 'dir')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, 'connectors'), { recursive: true })
    writeFileSync(join(dir, 'connectors', path), text)
  }
  const pkg = mkdtempSync(join(tmpdir(), 'api1099-pkg-'))
  dirs.push(pkg)
  mkdirSync(join(pkg, 'worker'))
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@vibase/server-d1', version: V }))
  writeFileSync(join(pkg, 'wrangler.base.jsonc'), JSON.stringify({ compatibility_date: '2026-07-30' }))
  writeFileSync(join(pkg, 'worker', 'core.js'), 'export default {}\n')
  const built: string[] = []
  const real = realDeps(
    { stdout: () => {}, stderr: () => {}, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    SERVER,
  )
  const deps = {
    ...real,
    cwd: dir,
    packageDir: pkg,
    runWrangler: (args: string[], o: Parameters<typeof real.runWrangler>[1]) => {
      const config = args[args.indexOf('-c') + 1] ?? ''
      if (config.endsWith('bundle.jsonc')) built.push(config)
      return real.runWrangler(args, o)
    },
  }
  return { dir, deps, built }
}

describe('API1099 D33 the reader over real preset-only files', () => {
  it('reads the integration names and each verify as data or a callback, and a preset-only connector has no channels or capabilities', () => {
    const f = folder({ 'acme-forms.ts': presetOnly('acme-forms', ['acme-forms', 'acme-signed']) })
    const read = readConnectors(f.deps, f.dir)
    expect(read.problems).toEqual([])
    expect(read.connectors).toHaveLength(1)
    expect(read.connectors[0]).toMatchObject({
      id: 'acme-forms',
      provider: 'acme-forms',
      channels: [],
      capabilities: [],
      inbound: [
        { name: 'acme-forms', verify: 'data' },
        { name: 'acme-signed', verify: 'callback' },
      ],
    })
  }, 60_000)

  it('a connector with a connect handler and no presets reports no inbound', () => {
    const f = folder({
      'plain.ts': `import { defineConnector, defineProvider } from '@vibase/connector'
export default defineConnector({ id: 'plain', provider: defineProvider({ id: 'plain' }), channels: ['email'], capabilities: ['capture'], connect: async () => undefined, inject: async () => undefined })
`,
    })
    const read = readConnectors(f.deps, f.dir)
    expect(read.problems).toEqual([])
    expect(read.connectors[0]).not.toHaveProperty('inbound')
  }, 60_000)

  it('a declaration that got past the kit (no connect, no inbound) is refused naming the file', () => {
    const f = folder({
      'hollow.ts': `export default { kind: 'vibase.connector', version: 1, id: 'hollow', provider: { kind: 'vibase.provider', version: 1, id: 'hollow' } }\n`,
    })
    const read = readConnectors(f.deps, f.dir)
    expect(read.connectors).toEqual([])
    expect(read.problems.join('\n')).toMatch(/connectors\/hollow\.ts: .*neither a connect handler nor any inbound/)
  }, 60_000)

  it('two real files offering one integration name are refused through prepareWorker, naming both files and the name, before the composed bundle', () => {
    const f = folder({ 'one.ts': presetOnly('one', ['shared']), 'two.ts': presetOnly('two', ['shared']) })
    let message = ''
    try {
      prepareWorker(f.deps, f.dir, 'smoked1')
    } catch (e) {
      expect(e).toBeInstanceOf(InstanceRefusal)
      message = (e as InstanceRefusal).message
    }
    expect(message).toMatch(/connectors\/one\.ts and connectors\/two\.ts/)
    expect(message).toMatch(/integration "shared"/)
    expect(f.built, 'the composed bundle was never configured').toEqual([])
  }, 60_000)
})
