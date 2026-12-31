// [[CHN213]] (as Tally's, [[CHN1071]] D4, D6): `buildZernioDms` emits the runtime closure of the connector's `src/index.ts` into `<outDir>/dist/` (its modules, no tests, no fake Zernio, no fixtures), imports only the kit and its own files,
// and writes nothing into `packages/connector-zernio-dms`.
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { zernioDmsProblems } from './layout.js'
import { zernioDmsBuildFixture } from './zernio-dms-build.fixture.js'

const ZERNIO = fileURLToPath(new URL('../../connector-zernio-dms/', import.meta.url))
const walk = (dir: string): string[] => {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue
    if (e.isDirectory()) out.push(...walk(join(dir, e.name)).map((f) => `${e.name}/${f}`))
    else out.push(e.name)
  }
  return out.sort()
}

let built: Awaited<ReturnType<typeof zernioDmsBuildFixture>>
let before: string[]
beforeAll(async () => {
  before = walk(ZERNIO)
  built = await zernioDmsBuildFixture()
}, 120_000)
afterAll(() => rmSync(built.root, { recursive: true, force: true }))

describe('buildZernioDms', () => {
  it("emits a .js and a .d.ts for each module of the connector's closure, only under dist/, with no tests, no fake Zernio and no source maps", () => {
    const modules = [
      'account',
      'backfill',
      'connect',
      'connected',
      'handle',
      'index',
      'ingress',
      'map',
      'read',
      'record',
      'run',
      'send',
      'signature',
      'step',
      'sweep',
      'sync-now',
      'tick',
      'walk',
      'workflows',
      'zernio',
    ]
    expect(built.files).toEqual(modules.flatMap((m) => [`dist/${m}.d.ts`, `dist/${m}.js`]).sort())
  })
  it('every import in the output is a relative file or @vibase/connector', () => {
    const imports = new Set<string>()
    for (const f of built.files)
      for (const m of readFileSync(join(built.root, f), 'utf8').matchAll(
        /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"\n]*)\1/g,
      ))
        imports.add(m[2]!)
    expect([...imports].every((i) => i.startsWith('.') || i === '@vibase/connector')).toBe(true)
  })
  it('writes nothing new under packages/connector-zernio-dms', () => {
    expect(walk(ZERNIO)).toEqual(before)
  })
  it('the built output passes the layout assertion once staged with the license and README', () => {
    expect(zernioDmsProblems(built.staged, built.version, built.kitVersion)).toEqual([])
  })
})
