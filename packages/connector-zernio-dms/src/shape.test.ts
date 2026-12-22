// CHN1134: the shipped source imports only the kit and its own files (the release scan holds the built output to the same), and the fake Zernio and fixtures stay out of what `index.ts` reaches.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = dirname(fileURLToPath(import.meta.url))
const specifiers = (source: string): string[] =>
  [...source.matchAll(/(?<!['"])\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] as string)
const shipped = readdirSync(SRC).filter(
  (f) =>
    /\.ts$/.test(f) &&
    !/\.(test|typecheck)\.ts$/.test(f) &&
    !/^(fake-zernio|fake-step|fixtures|history|workflow-kit)\.ts$/.test(f),
)

describe('the boundary', () => {
  it('no shipped source file imports anything but @vibase/connector and its own relative files', () => {
    expect(shipped).toContain('index.ts')
    for (const f of shipped)
      expect(
        specifiers(readFileSync(join(SRC, f), 'utf8')).filter((s) => !s.startsWith('.') && s !== '@vibase/connector'),
        f,
      ).toEqual([])
  })
  it('no shipped source file reaches the test kit', () => {
    for (const f of shipped)
      expect(
        specifiers(readFileSync(join(SRC, f), 'utf8')).filter((s) => /fake-zernio|fixtures/.test(s)),
        f,
      ).toEqual([])
  })
})
