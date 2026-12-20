import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import tally from './index.js'

// [[API1099]] D34: the connector contributes presets and nothing else, and its shipped source imports only the kit.
const SRC = dirname(fileURLToPath(import.meta.url))
const specifiers = (source: string): string[] =>
  [...source.matchAll(/(?<!['"])\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] as string)
const shipped = readdirSync(SRC).filter((f) => /\.ts$/.test(f) && !/\.(test|typecheck)\.ts$/.test(f))

describe('API1099 D34 the declaration', () => {
  it('is preset-only: id and provider tally, one preset tally, no connect, channels or capabilities', () => {
    expect(tally).toMatchObject({ kind: 'vibase.connector', version: 1, id: 'tally' })
    expect(tally.provider.id).toBe('tally')
    expect(Object.keys(tally.inbound)).toEqual(['tally'])
    expect(tally.connect).toBeUndefined()
    expect(tally.channels).toBeUndefined()
    expect(tally.capabilities).toBeUndefined()
    expect(tally.send).toBeUndefined()
    expect(tally.inject).toBeUndefined()
    expect(tally.inbound.tally.verify).toBeTypeOf('function')
    expect(tally.inbound.tally.normalize).toBeTypeOf('function')
  })
})

describe('API1099 D34 the boundary', () => {
  it('the scan flags a planted import of another package and node:*', () => {
    const planted = `import a from '@vibase/api'\nimport b from 'node:crypto'\nimport c from './x.js'\nimport { d } from '@vibase/connector'`
    expect(specifiers(planted).filter((s) => !s.startsWith('.') && s !== '@vibase/connector')).toEqual([
      '@vibase/api',
      'node:crypto',
    ])
  })
  it('no shipped source file imports anything but @vibase/connector and its own relative files', () => {
    expect(shipped).toContain('index.ts')
    for (const f of shipped)
      expect(
        specifiers(readFileSync(join(SRC, f), 'utf8')).filter((s) => !s.startsWith('.') && s !== '@vibase/connector'),
        f,
      ).toEqual([])
  })
})
