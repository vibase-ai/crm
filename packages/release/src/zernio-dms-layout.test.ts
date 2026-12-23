// [[CHN213]]: the staged `@vibase/connector-zernio-dms` package under the same layout rules as the sandbox's and Tally's (their rules are shown refusing in `tally-layout.test.ts`): the list of installable packages holds it, its generated manifest is its own,
// and each package's layout refuses another's manifest.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { INSTALLABLE_CONNECTORS } from './connector-packages.js'
import { ReleaseRefusal } from './errors.js'
import { zernioDmsSources } from './fixtures.js'
import { assertZernioDmsLayout, tallyProblems, zernioDmsProblems } from './layout.js'
import { listFiles } from './manifest.js'
import { stageZernioDms, zernioDmsPackageJson } from './stage.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function staged() {
  const s = zernioDmsSources()
  dirs.push(s.root)
  const dir = mkdtempSync(join(tmpdir(), 'chn213-zernio-'))
  dirs.push(dir)
  stageZernioDms({ ...s, outDir: dir })
  return { dir, s }
}

describe('the staged Zernio DM connector package', () => {
  it('holds exactly LICENSE, README.md, package.json and dist/*.js with a .d.ts each', () => {
    expect(listFiles(staged().dir).sort()).toEqual(
      ['LICENSE', 'README.md', 'package.json', 'dist/index.js', 'dist/index.d.ts'].sort(),
    )
  })
  it('its package.json is the generated one: ESM, no dependencies, one peer: the kit at >=K <1', () => {
    const { dir, s } = staged()
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    expect(pkg).toEqual(zernioDmsPackageJson(s.version, s.kitVersion))
    expect(pkg.name).toBe('@vibase/connector-zernio-dms')
    expect(pkg.dependencies).toBeUndefined()
    expect(pkg.peerDependencies).toEqual({ '@vibase/connector': `>=${s.kitVersion} <1` })
  })
  it('a clean staged package passes, and a built module that imports another package is refused naming the Zernio DM connector', () => {
    const { dir, s } = staged()
    expect(zernioDmsProblems(dir, s.version, s.kitVersion)).toEqual([])
    writeFileSync(join(dir, 'dist', 'index.js'), "import x from '@vibase/api'\n")
    expect(zernioDmsProblems(dir, s.version, s.kitVersion).join('\n')).toMatch(
      /dist\/index\.js imports @vibase\/api: the Zernio DM connector imports nothing but its own files and @vibase\/connector/,
    )
    expect(() => assertZernioDmsLayout(dir, s.version, s.kitVersion)).toThrow(ReleaseRefusal)
    expect(() => assertZernioDmsLayout(dir, s.version, s.kitVersion)).toThrow(/@vibase\/connector-zernio-dms/)
  })
  it('is the third of the four installable connector packages, and the layout of Tally refuses its package.json', () => {
    expect(INSTALLABLE_CONNECTORS.map((c) => [c.key, c.dir, c.name])).toEqual([
      ['sandbox', 'connector-sandbox', '@vibase/connector-sandbox'],
      ['tally', 'connector-tally', '@vibase/connector-tally'],
      ['zernio-dms', 'connector-zernio-dms', '@vibase/connector-zernio-dms'],
      ['outlook', 'connector-outlook', '@vibase/connector-outlook'],
    ])
    const { dir, s } = staged()
    expect(tallyProblems(dir, s.version, s.kitVersion).join('\n')).toMatch(
      /package\.json name is "@vibase\/connector-zernio-dms", expected/,
    )
  })
})
