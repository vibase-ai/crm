// [[OPS210]] D2/D3 as built (OPS240): five npm tarballs and one SHA256SUMS in dist, the old single tarball gone.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  automationSources,
  connectorSources,
  sandboxSources,
  sdkSources,
  sources,
  outlookSources,
  tallySources,
  zernioDmsSources,
} from './fixtures.js'
import { listFiles } from './manifest.js'
import { packRelease, packTemplate, UNCARRIED_DIR, verifySums } from './pack.js'
import {
  stageAutomation,
  stageClient,
  stageConnector,
  stageSandbox,
  stageSdk,
  stageServer,
  stageOutlook,
  stageTally,
  stageZernioDms,
} from './stage.js'

// Each case packs nine tarballs with `npm pack` (about a quarter of a second each): under a loaded machine the default five seconds is too tight.
vi.setConfig({ testTimeout: 30_000 })

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex')
const tarList = (tgz: string) =>
  execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => l !== '')
    .sort()

// CHN1117 D8: a connector's tarball carries its own version, not the product's.
const SANDBOX_V = '0.3.0'
const TALLY_V = '0.4.2'
const ZERNIO_V = '0.5.1'
const OUTLOOK_V = '0.6.3'
const OWN_VERSIONS = { sandbox: SANDBOX_V, tally: TALLY_V, 'zernio-dms': ZERNIO_V, outlook: OUTLOOK_V }
const ALL = { sandbox: true, tally: true, 'zernio-dms': true, outlook: true }
const BOTH = { connectorVersions: OWN_VERSIONS, carry: ALL }

function built() {
  const s = sources()
  dirs.push(s.root)
  const clientDir = tmp('ops240-c-')
  const serverDir = tmp('ops240-s-')
  stageClient({ ...s, outDir: clientDir })
  stageServer({ ...s, outDir: serverDir })
  const sdkSrc = sdkSources()
  dirs.push(sdkSrc.root)
  const sdkDir = tmp('ops693-sdk-')
  stageSdk({ ...sdkSrc, version: s.version, outDir: sdkDir })
  const automationSrc = automationSources()
  dirs.push(automationSrc.root)
  const automationDir = tmp('dx991-automation-')
  stageAutomation({ ...automationSrc, version: s.version, outDir: automationDir })
  const connectorSrc = connectorSources()
  dirs.push(connectorSrc.root)
  const connectorDir = tmp('chn1066-connector-')
  stageConnector({ ...connectorSrc, version: s.version, outDir: connectorDir })
  const sandboxSrc = sandboxSources()
  dirs.push(sandboxSrc.root)
  const sandboxDir = tmp('chn1071-sandbox-')
  stageSandbox({ ...sandboxSrc, version: SANDBOX_V, kitVersion: s.version, outDir: sandboxDir })
  const tallySrc = tallySources()
  dirs.push(tallySrc.root)
  const tallyDir = tmp('api1099-tally-')
  stageTally({ ...tallySrc, version: TALLY_V, kitVersion: s.version, outDir: tallyDir })
  const zernioSrc = zernioDmsSources()
  dirs.push(zernioSrc.root)
  const zernioDmsDir = tmp('chn213-zernio-')
  stageZernioDms({ ...zernioSrc, version: ZERNIO_V, kitVersion: s.version, outDir: zernioDmsDir })
  const outlookSrc = outlookSources()
  dirs.push(outlookSrc.root)
  const outlookDir = tmp('chn1133-outlook-')
  stageOutlook({ ...outlookSrc, version: OUTLOOK_V, kitVersion: s.version, outDir: outlookDir })
  const dist = tmp('ops240-dist-')
  return {
    s,
    clientDir,
    serverDir,
    sdkDir,
    automationDir,
    connectorDir,
    sandboxDir,
    tallyDir,
    zernioDmsDir,
    outlookDir,
    dist,
  }
}

describe('the build output, per package (the matrix: client x server)', () => {
  it('dist holds exactly vibase-cli-<v>.tgz, vibase-server-d1-<v>.tgz, vibase-sdk-<v>.tgz, vibase-automation-<v>.tgz, vibase-connector-<v>.tgz and SHA256SUMS: no vibase-<v>.tgz, and a stale one is removed', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    writeFileSync(join(dist, `vibase-${s.version}.tgz`), 'stale single tarball')
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    expect(readdirSync(dist).sort()).toEqual(
      [
        `vibase-cli-${s.version}.tgz`,
        `vibase-server-d1-${s.version}.tgz`,
        `vibase-sdk-${s.version}.tgz`,
        `vibase-automation-${s.version}.tgz`,
        `vibase-connector-${s.version}.tgz`,
        `vibase-connector-sandbox-${SANDBOX_V}.tgz`,
        `vibase-connector-tally-${TALLY_V}.tgz`,
        `vibase-connector-zernio-dms-${ZERNIO_V}.tgz`,
        `vibase-connector-outlook-${OUTLOOK_V}.tgz`,
        'SHA256SUMS',
      ].sort(),
    )
    expect(out).toEqual({
      client: join(dist, `vibase-cli-${s.version}.tgz`),
      server: join(dist, `vibase-server-d1-${s.version}.tgz`),
      sdk: join(dist, `vibase-sdk-${s.version}.tgz`),
      automation: join(dist, `vibase-automation-${s.version}.tgz`),
      connector: join(dist, `vibase-connector-${s.version}.tgz`),
      sandbox: join(dist, `vibase-connector-sandbox-${SANDBOX_V}.tgz`),
      tally: join(dist, `vibase-connector-tally-${TALLY_V}.tgz`),
      zernioDms: join(dist, `vibase-connector-zernio-dms-${ZERNIO_V}.tgz`),
      outlook: join(dist, `vibase-connector-outlook-${OUTLOOK_V}.tgz`),
      sums: join(dist, 'SHA256SUMS'),
    })
  })
  it("each tarball holds D3's list and nothing else", () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    expect(tarList(out.client)).toEqual(
      ['LICENSE', 'README.md', 'cli/vibase.js', 'package.json'].map((f) => `package/${f}`).sort(),
    )
    expect(tarList(out.server)).toEqual(
      listFiles(serverDir)
        .map((f) => `package/${f}`)
        .sort(),
    )
    expect(tarList(out.server)).toContain('package/release.json')
    expect(tarList(out.client)).not.toContain('package/release.json')
    expect(tarList(out.sdk)).toEqual(
      listFiles(sdkDir)
        .map((f) => `package/${f}`)
        .sort(),
    )
    expect(tarList(out.sdk)).toContain('package/dist/index.js')
    expect(tarList(out.automation)).toEqual(
      listFiles(automationDir)
        .map((f) => `package/${f}`)
        .sort(),
    )
    expect(tarList(out.automation)).toContain('package/dist/index.js')
    expect(tarList(out.connector)).toEqual(
      listFiles(connectorDir)
        .map((f) => `package/${f}`)
        .sort(),
    )
    expect(tarList(out.connector)).toContain('package/dist/index.js')
  })
  it('SHA256SUMS lists all eight tarballs, by file name, with the right sums, in the `sha256sum` format', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    const lines = readFileSync(out.sums, 'utf8').trimEnd().split('\n')
    expect(lines).toEqual([
      `${sha(out.client)}  vibase-cli-${s.version}.tgz`,
      `${sha(out.server)}  vibase-server-d1-${s.version}.tgz`,
      `${sha(out.sdk)}  vibase-sdk-${s.version}.tgz`,
      `${sha(out.automation)}  vibase-automation-${s.version}.tgz`,
      `${sha(out.connector)}  vibase-connector-${s.version}.tgz`,
      `${sha(out.sandbox)}  vibase-connector-sandbox-${SANDBOX_V}.tgz`,
      `${sha(out.tally)}  vibase-connector-tally-${TALLY_V}.tgz`,
      `${sha(out.zernioDms)}  vibase-connector-zernio-dms-${ZERNIO_V}.tgz`,
      `${sha(out.outlook)}  vibase-connector-outlook-${OUTLOOK_V}.tgz`,
    ])
    expect(verifySums(dist)).toEqual([])
  })
  it('verifySums names a tarball whose bytes changed, one that is missing, and one the file does not list', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    writeFileSync(out.client, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-cli-${s.version}.tgz (mismatch)`])
    rmSync(out.server)
    expect(verifySums(dist)).toContain(`vibase-server-d1-${s.version}.tgz (missing)`)
    writeFileSync(join(dist, 'vibase-other-0.1.0.tgz'), 'x')
    expect(verifySums(dist)).toContain('vibase-other-0.1.0.tgz (extra)')
  })
  it('verifySums flags a tampered automation tarball', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    writeFileSync(out.automation, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-automation-${s.version}.tgz (mismatch)`])
  })
  it('verifySums flags a tampered connector tarball', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    writeFileSync(out.connector, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-connector-${s.version}.tgz (mismatch)`])
  })
  it('verifySums flags a tampered sandbox tarball, and SHA256SUMS lists it', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    expect(readFileSync(out.sums, 'utf8')).toContain(`${sha(out.sandbox)}  vibase-connector-sandbox-${SANDBOX_V}.tgz`)
    expect(tarList(out.sandbox)).toContain('package/dist/index.js')
    writeFileSync(out.sandbox, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-connector-sandbox-${SANDBOX_V}.tgz (mismatch)`])
  })
  it('API1099: verifySums flags a tampered Tally tarball, and SHA256SUMS lists it', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    expect(readFileSync(out.sums, 'utf8')).toContain(`${sha(out.tally)}  vibase-connector-tally-${TALLY_V}.tgz`)
    expect(tarList(out.tally)).toEqual(
      listFiles(tallyDir)
        .map((f) => `package/${f}`)
        .sort(),
    )
    expect(tarList(out.tally)).toContain('package/dist/index.js')
    writeFileSync(out.tally, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-connector-tally-${TALLY_V}.tgz (mismatch)`])
  })
  it('verifySums flags a tampered SDK tarball', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    writeFileSync(out.sdk, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-sdk-${s.version}.tgz (mismatch)`])
  })
})

describe('the template tarball (OPS784 P5)', () => {
  const stagedTemplate = () => {
    const t = tmp('ops784-tpl-')
    mkdirSync(join(t, 'deep'))
    writeFileSync(join(t, 'package.json'), '{}')
    writeFileSync(join(t, 'vibase.json'), '{}')
    writeFileSync(join(t, 'deep', 'new.txt'), 'n')
    return t
  }
  it('packs every file of the staged template at the archive root, whatever the file set', () => {
    const dist = tmp('ops784-dist-')
    const out = packTemplate(stagedTemplate(), dist, '1.2.3')
    expect(out).toBe(join(dist, 'vibase-template-1.2.3.tgz'))
    const files = tarList(out)
      .map((f) => f.replace(/^\.\//, ''))
      .filter((f) => f && !f.endsWith('/'))
    expect(files).toEqual(['deep/new.txt', 'package.json', 'vibase.json'])
  })
  it('refuses a directory that is not a staged template', () => {
    expect(() => packTemplate(tmp('ops784-empty-'), tmp('ops784-dist-'), '1.2.3')).toThrow(/not a staged template/)
  })
  it('packRelease lists the template tarball in SHA256SUMS and verifySums accepts it', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
      templateDir: stagedTemplate(),
    })
    expect(out.template).toBe(join(dist, `vibase-template-${s.version}.tgz`))
    expect(readFileSync(out.sums, 'utf8')).toContain(`${sha(out.template!)}  vibase-template-${s.version}.tgz`)
    expect(verifySums(dist)).toEqual([])
  })
})

// CHN1117 D8: a connector the release does not carry is built and kept for the check, but is not in SHA256SUMS and not beside the release assets.
describe('the connectors a release carries (CHN1117 D8)', () => {
  const pack = (carry: { sandbox: boolean; tally: boolean; 'zernio-dms': boolean; outlook: boolean }) => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      connectorVersions: OWN_VERSIONS,
      carry,
    })
    const listed = readFileSync(out.sums, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('  ')[1])
    return { s, dist, out, listed }
  }
  it('carrying all: the four connector tarballs, at their own versions, are beside the others and listed', () => {
    const { dist, out, listed } = pack(ALL)
    expect(listed).toContain(`vibase-connector-sandbox-${SANDBOX_V}.tgz`)
    expect(listed).toContain(`vibase-connector-tally-${TALLY_V}.tgz`)
    expect(listed).toContain(`vibase-connector-zernio-dms-${ZERNIO_V}.tgz`)
    expect(listed).toContain(`vibase-connector-outlook-${OUTLOOK_V}.tgz`)
    expect(readdirSync(dist)).not.toContain(UNCARRIED_DIR)
    expect(out.sandbox).toBe(join(dist, `vibase-connector-sandbox-${SANDBOX_V}.tgz`))
  })
  it('carrying none: five product tarballs listed, all four connectors in dist/uncarried, still returned for the check', () => {
    const { s, dist, out, listed } = pack({ sandbox: false, tally: false, 'zernio-dms': false, outlook: false })
    expect(listed.sort()).toEqual(
      [
        `vibase-cli-${s.version}.tgz`,
        `vibase-server-d1-${s.version}.tgz`,
        `vibase-sdk-${s.version}.tgz`,
        `vibase-automation-${s.version}.tgz`,
        `vibase-connector-${s.version}.tgz`,
      ].sort(),
    )
    expect(readdirSync(join(dist, UNCARRIED_DIR)).sort()).toEqual(
      [
        `vibase-connector-sandbox-${SANDBOX_V}.tgz`,
        `vibase-connector-tally-${TALLY_V}.tgz`,
        `vibase-connector-zernio-dms-${ZERNIO_V}.tgz`,
        `vibase-connector-outlook-${OUTLOOK_V}.tgz`,
      ].sort(),
    )
    expect(out.sandbox).toBe(join(dist, UNCARRIED_DIR, `vibase-connector-sandbox-${SANDBOX_V}.tgz`))
    expect(out.tally).toBe(join(dist, UNCARRIED_DIR, `vibase-connector-tally-${TALLY_V}.tgz`))
    expect(out.zernioDms).toBe(join(dist, UNCARRIED_DIR, `vibase-connector-zernio-dms-${ZERNIO_V}.tgz`))
    expect(out.outlook).toBe(join(dist, UNCARRIED_DIR, `vibase-connector-outlook-${OUTLOOK_V}.tgz`))
    expect(
      existsSync(out.sandbox) && existsSync(out.tally) && existsSync(out.zernioDms) && existsSync(out.outlook),
    ).toBe(true)
  })
  it('carrying one: only that one is listed and beside the others; verifySums is clean', () => {
    const { dist, out, listed } = pack({ sandbox: false, tally: true, 'zernio-dms': true, outlook: false })
    expect(listed).toContain(`vibase-connector-tally-${TALLY_V}.tgz`)
    expect(listed).not.toContain(`vibase-connector-sandbox-${SANDBOX_V}.tgz`)
    expect(readdirSync(dist).filter((f) => f.endsWith('.tgz'))).not.toContain(
      `vibase-connector-sandbox-${SANDBOX_V}.tgz`,
    )
    expect(verifySums(dist)).toEqual([])
    expect(out.tally).toBe(join(dist, `vibase-connector-tally-${TALLY_V}.tgz`))
    expect(listed).not.toContain(`vibase-connector-outlook-${OUTLOOK_V}.tgz`)
    expect(out.outlook).toBe(join(dist, UNCARRIED_DIR, `vibase-connector-outlook-${OUTLOOK_V}.tgz`))
  })
  it('a later build removes a stale dist/uncarried', () => {
    const {
      s,
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
    } = built()
    mkdirSync(join(dist, UNCARRIED_DIR))
    writeFileSync(join(dist, UNCARRIED_DIR, 'vibase-connector-sandbox-0.0.1.tgz'), 'stale')
    packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
      dist,
      version: s.version,
      ...BOTH,
    })
    expect(existsSync(join(dist, UNCARRIED_DIR))).toBe(false)
  })
})
