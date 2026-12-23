// [[API1099]] D34 (generalising [[CHN1071]] D4, D6): the staged `@vibase/connector-tally` package and the layout assertion over it: the same rules as the sandbox's, over the list of installable connector packages. Each rule is shown refusing its fault.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ReleaseRefusal } from './errors.js'
import { tallySources } from './fixtures.js'
import { assertTallyLayout, sandboxProblems, tallyProblems } from './layout.js'
import { INSTALLABLE_CONNECTORS } from './connector-packages.js'
import { listFiles } from './manifest.js'
import { tallyPackageJson, stageTally } from './stage.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function staged() {
  const s = tallySources()
  dirs.push(s.root)
  const dir = mkdtempSync(join(tmpdir(), 'api1099-tally-'))
  dirs.push(dir)
  stageTally({ ...s, outDir: dir })
  return { dir, s }
}
const put = (dir: string, f: string, text: string) => {
  mkdirSync(dirname(join(dir, f)), { recursive: true })
  writeFileSync(join(dir, f), text)
}
const editJson = (file: string, f: (o: Record<string, any>) => void) => {
  const o = JSON.parse(readFileSync(file, 'utf8'))
  f(o)
  writeFileSync(file, JSON.stringify(o, null, 2))
}
const problems = (dir: string, v: string, kit = '0.12.0') => tallyProblems(dir, v, kit).join('\n')

describe('the staged connector package', () => {
  it('holds exactly LICENSE, README.md, package.json and dist/*.js with a .d.ts each', () => {
    expect(listFiles(staged().dir).sort()).toEqual(
      ['LICENSE', 'README.md', 'package.json', 'dist/index.js', 'dist/index.d.ts'].sort(),
    )
  })
  it('its package.json is the generated one: ESM, exports "." and "./package.json", no dependencies, one peer: the kit at >=K <1', () => {
    const { dir, s } = staged()
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    expect(pkg).toEqual(tallyPackageJson(s.version, s.kitVersion))
    expect(pkg.name).toBe('@vibase/connector-tally')
    expect(pkg.type).toBe('module')
    expect(pkg.dependencies).toBeUndefined()
    expect(pkg.peerDependencies).toEqual({ '@vibase/connector': `>=${s.kitVersion} <1` })
    for (const k of ['peerDependenciesMeta', 'optionalDependencies', 'devDependencies', 'bin', 'scripts'])
      expect(pkg[k]).toBeUndefined()
  })
  it('a clean staged package passes', () => {
    const { dir, s } = staged()
    expect(tallyProblems(dir, s.version, s.kitVersion)).toEqual([])
    expect(() => assertTallyLayout(dir, s.version, s.kitVersion)).not.toThrow()
  })
})

describe('each rule refuses its fault', () => {
  it('a file outside the list', () => {
    const { dir, s } = staged()
    put(dir, 'notes.txt', 'x')
    expect(problems(dir, s.version)).toMatch(/notes\.txt/)
  })
  it('a missing dist/index.js', () => {
    const { dir, s } = staged()
    rmSync(join(dir, 'dist', 'index.js'))
    expect(problems(dir, s.version)).toMatch(/dist\/index\.js/)
  })
  it('a .js with no .d.ts is an orphan', () => {
    const { dir, s } = staged()
    put(dir, 'dist/extra.js', 'export {}\n')
    expect(problems(dir, s.version)).toMatch(/dist\/extra\.js is an orphan/)
  })
  it('a test file in dist', () => {
    const { dir, s } = staged()
    put(dir, 'dist/a.test.js', 'export {}\n')
    put(dir, 'dist/a.test.d.ts', 'export {}\n')
    expect(problems(dir, s.version)).toMatch(/a\.test\.js is a test file/)
  })
  it('a built module may import @vibase/connector', () => {
    const { dir, s } = staged()
    put(dir, 'dist/index.js', "import { defineConnector } from '@vibase/connector'\nexport default defineConnector\n")
    expect(problems(dir, s.version)).toBe('')
  })
  it.each([
    ["import x from '@vibase/api'", '@vibase/api'],
    ["import x from 'node:fs'", 'node:fs'],
    ["export * from 'zod'", 'zod'],
    ["const m = await import('cloudflare:workers')", 'cloudflare:workers'],
  ])('a built module that imports %s', (line, spec) => {
    const { dir, s } = staged()
    put(dir, 'dist/index.js', `${line}\n`)
    expect(problems(dir, s.version)).toMatch(
      new RegExp(
        `dist/index\\.js imports ${spec}: the Tally connector imports nothing but its own files and @vibase/connector`,
      ),
    )
  })
  it('a dependency in package.json, the kit as an exact dependency (the old shape), or a second peer', () => {
    const { dir, s } = staged()
    editJson(join(dir, 'package.json'), (o) => (o.dependencies = { '@vibase/connector': s.version }))
    expect(problems(dir, s.version)).toMatch(/package\.json dependencies is/)
    editJson(join(dir, 'package.json'), (o) => {
      delete o.dependencies
      o.peerDependencies = { ...o.peerDependencies, zod: '*' }
    })
    expect(problems(dir, s.version)).toMatch(/package\.json peerDependencies is/)
  })
  it("a peer range that is not >=K <1 for the release's kit, or marked optional", () => {
    const { dir, s } = staged()
    editJson(join(dir, 'package.json'), (o) => (o.peerDependencies = { '@vibase/connector': '*' }))
    expect(problems(dir, s.version)).toMatch(/package\.json peerDependencies is/)
    expect(problems(dir, s.version, '0.99.0')).toMatch(/peerDependencies/)
    editJson(join(dir, 'package.json'), (o) => {
      o.peerDependencies = { '@vibase/connector': `>=${s.kitVersion} <1` }
      o.peerDependenciesMeta = { '@vibase/connector': { optional: true } }
    })
    expect(problems(dir, s.version)).toMatch(/package\.json peerDependenciesMeta is/)
  })
  it('a wrong version in package.json', () => {
    const { dir } = staged()
    expect(problems(dir, '9.9.9')).toMatch(/package\.json version is "0\.1\.0", expected "9\.9\.9"/)
  })
  it('a README that tells the reader to use the repository', () => {
    const { dir, s } = staged()
    put(dir, 'README.md', 'run pnpm -C packages/connector test\n')
    expect(problems(dir, s.version)).toMatch(/a customer has no repository/)
  })
  it('assertTallyLayout throws a ReleaseRefusal naming the package', () => {
    const { dir, s } = staged()
    put(dir, 'notes.txt', 'x')
    expect(() => assertTallyLayout(dir, s.version, s.kitVersion)).toThrow(ReleaseRefusal)
    expect(() => assertTallyLayout(dir, s.version, s.kitVersion)).toThrow(/@vibase\/connector-tally/)
  })
})

describe('the list of installable connector packages', () => {
  it('holds the sandbox, Tally, the Zernio DM connector and the Outlook connector, each a workspace package named @vibase/<directory>, and the layout of each refuses the other’s package.json', () => {
    expect(INSTALLABLE_CONNECTORS.map((c) => [c.key, c.dir, c.name])).toEqual([
      ['sandbox', 'connector-sandbox', '@vibase/connector-sandbox'],
      ['tally', 'connector-tally', '@vibase/connector-tally'],
      ['zernio-dms', 'connector-zernio-dms', '@vibase/connector-zernio-dms'],
      ['outlook', 'connector-outlook', '@vibase/connector-outlook'],
    ])
    const { dir, s } = staged()
    expect(sandboxProblems(dir, s.version, s.kitVersion).join('\n')).toMatch(
      /package\.json name is "@vibase\/connector-tally", expected/,
    )
  })
})
