import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  automationPackageJson,
  clientPackageJson,
  connectorPackageJson,
  sandboxPackageJson,
  sdkPackageJson,
  serverPackageJson,
  tallyPackageJson,
  zernioDmsPackageJson,
  outlookPackageJson,
} from './stage.js'

// OPS262 D1, D2: every workspace package is @vibase/<directory>; every one stays private (only the five generated release
// package.json files, @vibase/cli, @vibase/server-d1, @vibase/sdk, @vibase/automation and @vibase/connector, are ever published); the published names equal the workspace names, and the published package.json files
// depend on no @vibase/* package, except `@vibase/automation`, whose one dependency is `@vibase/sdk` at the release version ([[DX991]] D13).
const PACKAGES = new URL('../../', import.meta.url).pathname
const workspace = readdirSync(PACKAGES)
  .filter((d) => existsSync(join(PACKAGES, d, 'package.json')))
  .map((d) => ({
    dir: d,
    pkg: JSON.parse(readFileSync(join(PACKAGES, d, 'package.json'), 'utf8')) as {
      name: string
      private?: boolean
      dependencies?: Record<string, string>
    },
  }))

describe('OPS262 workspace package names', () => {
  it('every package is named @vibase/<directory>', () => {
    expect(workspace.map((w) => [w.dir, w.pkg.name])).toEqual(workspace.map((w) => [w.dir, `@vibase/${w.dir}`]))
  })
  it('every workspace package is private: true, so none can be published under the @vibase scope', () => {
    expect(workspace.filter((w) => w.pkg.private !== true).map((w) => w.dir)).toEqual([])
  })
  it('the published package names equal the workspace names of cli, server-d1, sdk, automation, connector, connector-sandbox, connector-tally, connector-zernio-dms and connector-outlook', () => {
    const byDir = Object.fromEntries(workspace.map((w) => [w.dir, w.pkg.name]))
    expect(clientPackageJson('1.2.3').name).toBe(byDir.cli)
    expect(serverPackageJson('1.2.3', '4.5.6', {}).name).toBe(byDir['server-d1'])
    expect(sdkPackageJson('1.2.3').name).toBe(byDir.sdk)
    expect(automationPackageJson('1.2.3').name).toBe(byDir.automation)
    expect(connectorPackageJson('1.2.3').name).toBe(byDir.connector)
    expect(sandboxPackageJson('1.2.3', '4.5.6').name).toBe(byDir['connector-sandbox'])
    expect(tallyPackageJson('1.2.3', '4.5.6').name).toBe(byDir['connector-tally'])
    expect(zernioDmsPackageJson('1.2.3', '4.5.6').name).toBe(byDir['connector-zernio-dms'])
    expect(outlookPackageJson('1.2.3', '4.5.6').name).toBe(byDir['connector-outlook'])
  })
  it('none of the published package.json files depends on any @vibase/* package, except @vibase/automation on @vibase/sdk and @vibase/server-d1 on @vibase/cli, each at its own version (AGT1045 D8)', () => {
    expect(serverPackageJson('1.2.3', '4.5.6', {}).dependencies).toMatchObject({ '@vibase/cli': '1.2.3' })
    for (const p of [clientPackageJson('1.2.3'), sdkPackageJson('1.2.3'), connectorPackageJson('1.2.3')]) {
      const deps = Object.keys({
        ...(p.dependencies as object),
        ...(p.devDependencies as object),
        ...(p.peerDependencies as object),
        ...(p.optionalDependencies as object),
      })
      expect(deps.filter((d) => d.startsWith('@vibase/'))).toEqual([])
    }
    const server = serverPackageJson('1.2.3', '4.5.6', {})
    expect(Object.keys(server.dependencies as object).filter((d) => d.startsWith('@vibase/'))).toEqual(['@vibase/cli'])
    for (const field of ['devDependencies', 'peerDependencies', 'optionalDependencies'])
      expect(Object.keys((server[field] as object) ?? {})).toEqual([])
    const automation = automationPackageJson('1.2.3')
    expect(automation.dependencies).toEqual({ '@vibase/sdk': '1.2.3' })
    for (const field of ['devDependencies', 'optionalDependencies'])
      expect(Object.keys((automation[field] as object) ?? {})).toEqual([])
    expect(Object.keys(automation.peerDependencies as object)).toEqual(['@cloudflare/workers-types'])
  })
  it("each published package.json's repository.directory is the workspace folder of that package", () => {
    for (const p of [
      clientPackageJson('1.2.3'),
      serverPackageJson('1.2.3', '4.5.6', {}),
      sdkPackageJson('1.2.3'),
      automationPackageJson('1.2.3'),
      connectorPackageJson('1.2.3'),
      sandboxPackageJson('1.2.3', '4.5.6'),
      tallyPackageJson('1.2.3', '4.5.6'),
      zernioDmsPackageJson('1.2.3', '4.5.6'),
      outlookPackageJson('1.2.3', '4.5.6'),
    ]) {
      const { directory } = p.repository as { directory: string }
      const own = workspace.find((w) => w.pkg.name === p.name)
      expect(directory).toBe(`packages/${own?.dir}`)
    }
  })
})

// CHN1117 D4: a published connector has no dependencies and one peer, the kit at `>=K <1` (K the kit of the release that publishes it), not optional.
/** `>=X.Y.Z <N` on plain x.y.z versions (what the published range is), without a semver dependency. */
function satisfies(version: string, range: string): boolean {
  const m = /^>=(\d+)\.(\d+)\.(\d+) <(\d+)$/.exec(range)
  if (!m) throw new Error(`not a >=X.Y.Z <N range: ${range}`)
  const v = version.split('.').map(Number) as [number, number, number]
  const floor = [Number(m[1]), Number(m[2]), Number(m[3])] as const
  const cmp = v[0] - floor[0] || v[1] - floor[1] || v[2] - floor[2]
  return cmp >= 0 && v[0] < Number(m[4])
}

describe.each([
  ['the sandbox', sandboxPackageJson],
  ['Tally', tallyPackageJson],
  ['the Zernio DM connector', zernioDmsPackageJson],
  ['the Outlook connector', outlookPackageJson],
])('%s published manifest (CHN1117 D4)', (_name, json) => {
  const m = json('0.3.1', '0.12.0')
  it('has its own version and no dependencies of any kind but the one peer', () => {
    expect(m.version).toBe('0.3.1')
    for (const field of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'bundledDependencies',
      'bundleDependencies',
    ])
      expect(m[field], field).toBeUndefined()
  })
  it('peers on exactly one @vibase package, the kit, at >=K <1 with K the kit version passed in', () => {
    expect(m.peerDependencies).toEqual({ '@vibase/connector': '>=0.12.0 <1' })
    expect(json('0.3.1', '0.15.2').peerDependencies).toEqual({ '@vibase/connector': '>=0.15.2 <1' })
  })
  it('does not make the peer optional', () => {
    expect(m.peerDependenciesMeta).toBeUndefined()
  })
  it('the range admits the kit of its own release and not the next major', () => {
    const range = (m.peerDependencies as Record<string, string>)['@vibase/connector']!
    const [, floor] = /^>=(\S+) <1$/.exec(range)!
    expect(floor).toBe('0.12.0')
    expect(satisfies('0.12.0', range)).toBe(true)
    expect(satisfies('0.99.4', range)).toBe(true)
    expect(satisfies('0.11.9', range)).toBe(false)
    expect(satisfies('1.0.0', range)).toBe(false)
  })
})
