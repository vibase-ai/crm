// [[OPS237]] P1 (the tag check, a matrix) and P2 (the release-asset list).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type CarriedConnector, decideTag, releaseAssets, releaseNotes } from './ci.js'
import { OUTLOOK, SANDBOX, TALLY, ZERNIO_DMS } from './connector-packages.js'
import { UNCARRIED_DIR } from './pack.js'
import { ReleaseRefusal } from './errors.js'

describe('the tag check (P1)', () => {
  it('v<version> exactly selects the release path', () => {
    expect(decideTag({ refType: 'tag', refName: 'v0.1.0' }, '0.1.0')).toEqual({ mode: 'release', tag: 'v0.1.0' })
  })
  it('v<another version> refuses, naming the tag and the version', () => {
    expect(() => decideTag({ refType: 'tag', refName: 'v0.2.0' }, '0.1.0')).toThrow(
      /v0\.2\.0.*0\.1\.0|0\.1\.0.*v0\.2\.0/,
    )
    expect(() => decideTag({ refType: 'tag', refName: 'v0.2.0' }, '0.1.0')).toThrow(ReleaseRefusal)
  })
  it.each(['v1', 'release-0.1.0', '0.1.0', 'v0.1', 'v0.1.0.0', 'V0.1.0', 'v0.1.0 '])(
    'a tag that is not v<semver> (%s) refuses',
    (name) => {
      expect(() => decideTag({ refType: 'tag', refName: name }, '0.1.0')).toThrow(ReleaseRefusal)
    },
  )
  it('a prerelease tag equal to a prerelease version passes (changesets pre mode); against another version it refuses', () => {
    expect(decideTag({ refType: 'tag', refName: 'v0.2.0-rc.0' }, '0.2.0-rc.0')).toEqual({
      mode: 'release',
      tag: 'v0.2.0-rc.0',
    })
    expect(() => decideTag({ refType: 'tag', refName: 'v0.1.0-rc.1' }, '0.1.0')).toThrow(/0\.1\.0/)
  })
  it('the refusal names the source of the version: the five fixed-group package.json files, and not a connector (its version is its own)', () => {
    for (const p of ['packages/cli', 'packages/server-d1', 'packages/sdk', 'packages/automation', 'packages/connector'])
      expect(() => decideTag({ refType: 'tag', refName: 'v0.2.0' }, '0.1.0')).toThrow(new RegExp(`${p}[ ,]`))
    expect(() => decideTag({ refType: 'tag', refName: 'v0.2.0' }, '0.1.0')).not.toThrow(/packages\/connector-/)
    expect(() => decideTag({ refType: 'tag', refName: 'v0.2.0' }, '0.1.0')).not.toThrow(/packages\/release/)
  })
  it('a dispatch run (a branch ref, or none) selects build-only and never the release path', () => {
    expect(decideTag({ refType: 'branch', refName: 'main' }, '0.1.0')).toEqual({ mode: 'build-only' })
    expect(decideTag({}, '0.1.0')).toEqual({ mode: 'build-only' })
  })
})

const roots: string[] = []
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})
const dist = (files: string[]) => {
  const d = mkdtempSync(join(tmpdir(), 'ops237-dist-'))
  roots.push(d)
  for (const f of files) writeFileSync(join(d, f), f)
  return d
}
const PRODUCT = [
  'vibase-cli-0.1.0.tgz',
  'vibase-server-d1-0.1.0.tgz',
  'vibase-sdk-0.1.0.tgz',
  'vibase-automation-0.1.0.tgz',
  'vibase-connector-0.1.0.tgz',
]
const SANDBOX_TGZ = 'vibase-connector-sandbox-0.3.0.tgz'
const TALLY_TGZ = 'vibase-connector-tally-0.4.2.tgz'
const ZERNIO_TGZ = 'vibase-connector-zernio-dms-0.5.1.tgz'
const OUTLOOK_TGZ = 'vibase-connector-outlook-0.6.3.tgz'
type Key = 'sandbox' | 'tally' | 'zernio-dms' | 'outlook'
const TGZ: Record<Key, string> = {
  sandbox: SANDBOX_TGZ,
  tally: TALLY_TGZ,
  'zernio-dms': ZERNIO_TGZ,
  outlook: OUTLOOK_TGZ,
}
const TAIL = ['vibase-template-0.1.0.tgz', 'SHA256SUMS']
const CARRIED: Record<Key, CarriedConnector> = {
  sandbox: { connector: SANDBOX, version: '0.3.0' },
  tally: { connector: TALLY, version: '0.4.2' },
  'zernio-dms': { connector: ZERNIO_DMS, version: '0.5.1' },
  outlook: { connector: OUTLOOK, version: '0.6.3' },
}
const carrying = (...keys: Key[]): CarriedConnector[] => keys.map((k) => CARRIED[k])
const filesFor = (...keys: Key[]) => [...PRODUCT, ...keys.map((k) => TGZ[k]), ...TAIL]

// CHN1117 D8: the release carries the five product tarballs, the template, SHA256SUMS and only the connectors it carries, each at its own version.
describe('the release asset list (P2, CHN1117 D8), matrix', () => {
  it.each([
    [[] as Key[]],
    [['sandbox'] as Key[]],
    [['tally'] as Key[]],
    [['zernio-dms'] as Key[]],
    [['outlook'] as Key[]],
    [['sandbox', 'tally', 'zernio-dms', 'outlook'] as Key[]],
  ])(
    'with the connectors carried %j it returns exactly the five tarballs, those connectors (own versions), the template and SHA256SUMS, as paths in dist',
    (keys) => {
      const d = dist(filesFor(...keys))
      const want = [...PRODUCT, ...keys.map((k) => TGZ[k]), ...TAIL]
      expect(releaseAssets(d, '0.1.0', carrying(...keys))).toEqual(want.map((f) => join(d, f)))
    },
  )
  it.each(PRODUCT)('a missing product tarball (%s) refuses, naming it', (f) => {
    expect(() => releaseAssets(dist(filesFor().filter((x) => x !== f)), '0.1.0', [])).toThrow(
      new RegExp(`${f.replace(/\./g, '\\.')} is missing`),
    )
  })
  it('a missing connector the release carries refuses, naming it (absence mutation)', () => {
    expect(() => releaseAssets(dist(filesFor('tally')), '0.1.0', carrying('sandbox', 'tally'))).toThrow(
      /vibase-connector-sandbox-0\.3\.0\.tgz is missing/,
    )
    expect(() => releaseAssets(dist(filesFor('sandbox')), '0.1.0', carrying('sandbox', 'tally'))).toThrow(
      /vibase-connector-tally-0\.4\.2\.tgz is missing/,
    )
    expect(() => releaseAssets(dist(filesFor('sandbox')), '0.1.0', carrying('sandbox', 'zernio-dms'))).toThrow(
      /vibase-connector-zernio-dms-0\.5\.1\.tgz is missing/,
    )
    expect(() => releaseAssets(dist(filesFor('sandbox')), '0.1.0', carrying('sandbox', 'outlook'))).toThrow(
      /vibase-connector-outlook-0\.6\.3\.tgz is missing/,
    )
  })
  it('a connector tarball the release does not carry, left in dist, is extra and refuses', () => {
    expect(() => releaseAssets(dist(filesFor('sandbox', 'tally')), '0.1.0', carrying('sandbox'))).toThrow(
      /vibase-connector-tally-0\.4\.2\.tgz is extra/,
    )
    expect(() => releaseAssets(dist(filesFor('sandbox')), '0.1.0', [])).toThrow(
      /vibase-connector-sandbox-0\.3\.0\.tgz is extra/,
    )
    expect(() => releaseAssets(dist(filesFor('zernio-dms')), '0.1.0', [])).toThrow(
      /vibase-connector-zernio-dms-0\.5\.1\.tgz is extra/,
    )
    expect(() => releaseAssets(dist(filesFor('outlook')), '0.1.0', [])).toThrow(
      /vibase-connector-outlook-0\.6\.3\.tgz is extra/,
    )
  })
  it('a connector tarball of the product version, not its own, refuses (missing the right one, extra the wrong one)', () => {
    const d = dist([...PRODUCT, 'vibase-connector-sandbox-0.1.0.tgz', ...TAIL])
    expect(() => releaseAssets(d, '0.1.0', carrying('sandbox'))).toThrow(
      /vibase-connector-sandbox-0\.3\.0\.tgz is missing.*vibase-connector-sandbox-0\.1\.0\.tgz is extra/,
    )
  })
  it('OPS784 P5: a missing template tarball refuses, naming it', () => {
    expect(() => releaseAssets(dist(filesFor().filter((f) => !f.includes('template'))), '0.1.0', [])).toThrow(
      /vibase-template-0\.1\.0\.tgz is missing/,
    )
  })
  it('a missing SHA256SUMS refuses', () => {
    expect(() => releaseAssets(dist(filesFor().filter((f) => f !== 'SHA256SUMS')), '0.1.0', [])).toThrow(/SHA256SUMS/)
  })
  it('an extra file refuses, naming it', () => {
    expect(() => releaseAssets(dist([...filesFor(), 'notes.txt']), '0.1.0', [])).toThrow(/notes\.txt/)
  })
  it('a directory named template and a directory named uncarried are accepted and not returned', () => {
    const d = dist(filesFor('sandbox'))
    mkdirSync(join(d, 'template'))
    mkdirSync(join(d, UNCARRIED_DIR))
    writeFileSync(join(d, UNCARRIED_DIR, TALLY_TGZ), 'x')
    expect(releaseAssets(d, '0.1.0', carrying('sandbox'))).toEqual(filesFor('sandbox').map((f) => join(d, f)))
  })
  it('a second directory beside them, or a file named template, still refuses by name', () => {
    const d = dist(filesFor())
    mkdirSync(join(d, 'template'))
    mkdirSync(join(d, 'other'))
    expect(() => releaseAssets(d, '0.1.0', [])).toThrow(/other/)
    expect(() => releaseAssets(dist([...filesFor(), 'template']), '0.1.0', [])).toThrow(/template/)
  })
  it('an extra directory refuses', () => {
    const d = dist(filesFor())
    mkdirSync(join(d, 'sub'))
    expect(() => releaseAssets(d, '0.1.0', [])).toThrow(/sub/)
  })
  it('a tarball of another product version refuses', () => {
    const d = dist(['vibase-cli-0.1.0.tgz', 'vibase-server-d1-0.0.9.tgz', 'vibase-sdk-0.1.0.tgz', 'SHA256SUMS'])
    expect(() => releaseAssets(d, '0.1.0', [])).toThrow(/vibase-server-d1-0\.0\.9\.tgz/)
  })
})

describe('the draft release notes (D8)', () => {
  it('name the connectors carried with their own versions', () => {
    const t = releaseNotes('v0.12.0', carrying('sandbox', 'tally', 'zernio-dms', 'outlook'))
    expect(t).toMatch(/@vibase\/connector-sandbox@0\.3\.0/)
    expect(t).toMatch(/@vibase\/connector-tally@0\.4\.2/)
    expect(t).toMatch(/@vibase\/connector-zernio-dms@0\.5\.1/)
    expect(t).toMatch(/@vibase\/connector-outlook@0\.6\.3/)
    expect(t).toMatch(/v0\.12\.0/)
  })
  it('say that no connector is carried when none is, and name no connector version', () => {
    const t = releaseNotes('v0.12.0', [])
    expect(t).toMatch(/No connector is carried/)
    expect(t).not.toMatch(/@vibase\/connector-(sandbox|tally|zernio-dms|outlook)@/)
  })
  it('point to the changelog of each product package, and name the packages', () => {
    const t = releaseNotes('v0.12.0', [])
    for (const p of ['cli', 'server-d1', 'sdk', 'automation', 'connector'])
      expect(t).toMatch(new RegExp(`packages/${p}/CHANGELOG\\.md`))
    for (const n of ['@vibase/sdk', '@vibase/automation', '@vibase/connector']) expect(t).toContain(n)
  })
})
