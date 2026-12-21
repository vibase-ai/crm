// [[API1099]] D34 (as Tally's, [[CHN1071]] D4, D6): `buildTally` emits the runtime closure of Tally's `src/index.ts` into `<outDir>/dist/`, imports only the kit, and writes nothing into `packages/connector-tally`.
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tallyBuildFixture } from './tally-build.fixture.js'
import { tallyProblems } from './layout.js'

const TALLY = fileURLToPath(new URL('../../connector-tally/', import.meta.url))
const walk = (dir: string): string[] => {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue
    if (e.isDirectory()) out.push(...walk(join(dir, e.name)).map((f) => `${e.name}/${f}`))
    else out.push(e.name)
  }
  return out.sort()
}

let built: Awaited<ReturnType<typeof tallyBuildFixture>>
let before: string[]
beforeAll(async () => {
  before = walk(TALLY)
  built = await tallyBuildFixture()
}, 120_000)
afterAll(() => rmSync(built.root, { recursive: true, force: true }))

describe('buildTally', () => {
  it("emits a .js and a .d.ts for Tally's one module, only under dist/, with no tests or source maps", () => {
    const modules = ['index']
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
  it('writes nothing new under packages/connector-tally', () => {
    expect(walk(TALLY)).toEqual(before)
  })
  it('the built output passes the layout assertion once staged with the license and README', () => {
    expect(tallyProblems(built.staged, built.version, built.kitVersion)).toEqual([])
  })
})
