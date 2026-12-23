// [[OPS693]] D8: `scripts/prepare-release.mjs` checks the SDK's version beside the other two and prints five publish lines, the SDK first, then the automation helper. The script's checks that need git and
// GitHub are not run here; its version rule and its printed lines are the two functions of `scripts/prepare-release-lib.mjs` it calls.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPTS = fileURLToPath(new URL('../../../scripts/', import.meta.url))
const lib = () => import(/* @vite-ignore */ `${SCRIPTS}prepare-release-lib.mjs`) as Promise<any>
const roots: string[] = []
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})
const workspace = (v: {
  cli: string
  server: string
  sdk: string
  automation?: string
  connector?: string
  sandbox?: string
  tally?: string
  zernio?: string
  outlook?: string
}) => {
  const root = mkdtempSync(join(tmpdir(), 'ops693-prep-'))
  roots.push(root)
  for (const [dir, version] of [
    ['cli', v.cli],
    ['server-d1', v.server],
    ['sdk', v.sdk],
    ['automation', v.automation ?? v.sdk],
    ['connector', v.connector ?? v.sdk],
    ['connector-sandbox', v.sandbox ?? v.sdk],
    ['connector-tally', v.tally ?? v.sdk],
    ['connector-zernio-dms', v.zernio ?? v.sdk],
    ['connector-outlook', v.outlook ?? v.sdk],
  ] as const) {
    mkdirSync(join(root, 'packages', dir), { recursive: true })
    writeFileSync(join(root, 'packages', dir, 'package.json'), JSON.stringify({ version }))
  }
  return root
}
const SAME = { cli: '0.4.0', server: '0.4.0', sdk: '0.4.0' }

describe('prepare-release.mjs (D8, CHN1117 D8)', () => {
  it('the version is the one the fixed-group packages share', async () => {
    const { releaseVersion } = await lib()
    expect(releaseVersion(workspace(SAME))).toBe('0.4.0')
  })
  it('connectors at versions of their own are accepted (CHN1117 D8)', async () => {
    const { releaseVersion } = await lib()
    expect(
      releaseVersion(workspace({ ...SAME, sandbox: '0.2.0', tally: '0.9.9', zernio: '0.9.1', outlook: '0.9.2' })),
    ).toBe('0.4.0')
  })
  it('two of the fixed group differing refuse, naming each and its version; a missing manifest of them refuses', async () => {
    const { releaseVersion } = await lib()
    const f = () => releaseVersion(workspace({ ...SAME, sdk: '0.3.0', automation: '0.2.0' }))
    for (const re of [
      /@vibase\/cli 0\.4\.0/,
      /@vibase\/sdk 0\.3\.0/,
      /@vibase\/automation 0\.2\.0/,
      /@vibase\/connector 0\.3\.0/,
    ])
      expect(f).toThrow(re)
    expect(() => releaseVersion(workspace({ ...SAME, connector: '0.3.0' }))).toThrow(/@vibase\/connector 0\.3\.0/)
    const root = workspace(SAME)
    rmSync(join(root, 'packages', 'connector', 'package.json'))
    expect(() => releaseVersion(root)).toThrow()
  })
  it('the script itself exits 1 with that refusal when run in such a workspace', () => {
    const root = workspace({ ...SAME, sdk: '0.3.0' })
    const r = spawnSync('node', [join(SCRIPTS, 'prepare-release.mjs'), '--dry-run'], { cwd: root, encoding: 'utf8' })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/@vibase\/sdk 0\.3\.0/)
  })
  it('the script does not refuse connectors of their own versions (it goes on to its git checks)', () => {
    const root = workspace({ ...SAME, sandbox: '0.2.0', tally: '0.9.9', zernio: '0.9.1', outlook: '0.9.2' })
    const r = spawnSync('node', [join(SCRIPTS, 'prepare-release.mjs'), '--dry-run'], { cwd: root, encoding: 'utf8' })
    expect(r.stderr).not.toMatch(/differ/)
    expect(r.stderr).toMatch(/run this on main|not a git repository|git/i)
  })
})

const sumsText = (files: string[]) => files.map((f) => `${'a'.repeat(64)}  ${f}`).join('\n') + '\n'
const PRODUCT = (v: string) => [
  `vibase-cli-${v}.tgz`,
  `vibase-server-d1-${v}.tgz`,
  `vibase-sdk-${v}.tgz`,
  `vibase-automation-${v}.tgz`,
  `vibase-connector-${v}.tgz`,
]

describe('the publish lines follow SHA256SUMS (CHN1117 D8)', () => {
  it('with all four connectors carried: the SDK, the automation helper, the kit, the connectors at their own versions, the CLI, the server (AGT1045 D8)', async () => {
    const { publishPlan, publishLines } = await lib()
    const plan = publishPlan(
      sumsText([
        ...PRODUCT('0.12.0'),
        'vibase-connector-outlook-0.9.4.tgz',
        'vibase-connector-zernio-dms-0.10.0.tgz',
        'vibase-connector-tally-0.10.1.tgz',
        'vibase-connector-sandbox-0.11.0.tgz',
        'vibase-template-0.12.0.tgz',
      ]),
    )
    expect(publishLines(plan)).toEqual([
      'npm publish vibase-sdk-0.12.0.tgz --access public',
      'npm publish vibase-automation-0.12.0.tgz --access public',
      'npm publish vibase-connector-0.12.0.tgz --access public',
      'npm publish vibase-connector-sandbox-0.11.0.tgz --access public',
      'npm publish vibase-connector-tally-0.10.1.tgz --access public',
      'npm publish vibase-connector-zernio-dms-0.10.0.tgz --access public',
      'npm publish vibase-connector-outlook-0.9.4.tgz --access public',
      'npm publish vibase-cli-0.12.0.tgz --access public',
      'npm publish vibase-server-d1-0.12.0.tgz --access public',
    ])
    expect(plan.map((p: any) => `${p.name}@${p.version}`)).toContain('@vibase/connector-tally@0.10.1')
  })
  it('names only the connectors listed: one carried, or none (the five product packages are published and it says so)', async () => {
    const { publishPlan, publishLines, carriedSummary } = await lib()
    const one = publishPlan(
      sumsText([...PRODUCT('0.12.0'), 'vibase-connector-tally-0.12.0.tgz', 'vibase-template-0.12.0.tgz']),
    )
    expect(publishLines(one).filter((l: string) => /connector-(sandbox|tally|zernio-dms|outlook)/.test(l))).toEqual([
      'npm publish vibase-connector-tally-0.12.0.tgz --access public',
    ])
    expect(carriedSummary(one)).toMatch(/@vibase\/connector-tally@0\.12\.0/)
    expect(carriedSummary(one)).not.toMatch(/sandbox/)
    const none = publishPlan(sumsText([...PRODUCT('0.12.0'), 'vibase-template-0.12.0.tgz']))
    expect(publishLines(none)).toHaveLength(5)
    expect(publishLines(none).join('\n')).not.toMatch(/connector-(sandbox|tally|zernio-dms|outlook)/)
    expect(carriedSummary(none)).toMatch(/no connector carried/)
  })
  it('does not treat the template, or a line that is not a checksum line, as a package', async () => {
    const { publishPlan } = await lib()
    const plan = publishPlan(
      `${sumsText(PRODUCT('0.1.0'))}${'b'.repeat(64)}  vibase-template-0.1.0.tgz\nnot a sum line\n`,
    )
    expect(plan).toHaveLength(5)
  })

  it('assertProductListed refuses a plan missing a product package or at another version, naming it', async () => {
    const { publishPlan, assertProductListed } = await lib()
    const ok = publishPlan(sumsText(PRODUCT('0.12.0')))
    expect(() => assertProductListed(ok, '0.12.0')).not.toThrow()
    const noServer = publishPlan(sumsText(PRODUCT('0.12.0').filter((f) => !f.includes('server-d1'))))
    expect(() => assertProductListed(noServer, '0.12.0')).toThrow(/@vibase\/server-d1 is not listed/)
    const stale = publishPlan(
      sumsText([...PRODUCT('0.12.0').filter((f) => !f.includes('-sdk-')), 'vibase-sdk-0.11.0.tgz']),
    )
    expect(() => assertProductListed(stale, '0.12.0')).toThrow(/@vibase\/sdk is listed at 0\.11\.0, not 0\.12\.0/)
    expect(() => assertProductListed([], '0.12.0')).toThrow(/sdk.*automation.*connector.*cli.*server-d1/)
  })
  it('publish-release --dry-run refuses SHA256SUMS without the server line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1117-rel-'))
    roots.push(dir)
    const files = PRODUCT('0.12.0').filter((f) => !f.includes('server-d1'))
    const sums = files.map((f) => {
      writeFileSync(join(dir, f), f)
      return `${createHash('sha256').update(f).digest('hex')}  ${f}`
    })
    writeFileSync(join(dir, 'SHA256SUMS'), `${sums.join('\n')}\n`)
    const r = spawnSync('node', [join(SCRIPTS, 'publish-release.mjs'), '0.12.0', '--dry-run', '--from', dir], {
      encoding: 'utf8',
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/@vibase\/server-d1 is not listed/)
  })

  // `publish-release --dry-run` over a real directory with `gh` stubbed: its lines and its wait list are the plan's.
  const dryRun = (files: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1117-rel-'))
    roots.push(dir)
    const sums: string[] = []
    for (const f of files) {
      writeFileSync(join(dir, f), f)
      sums.push(`${createHash('sha256').update(f).digest('hex')}  ${f}`)
    }
    writeFileSync(join(dir, 'SHA256SUMS'), `${sums.join('\n')}\n`)
    const bin = mkdtempSync(join(tmpdir(), 'chn1117-bin-'))
    roots.push(bin)
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho true\n', { mode: 0o755 })
    return spawnSync('node', [join(SCRIPTS, 'publish-release.mjs'), '0.12.0', '--dry-run', '--from', dir], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    })
  }
  it('publish-release --dry-run prints the carried connectors in order and waits for exactly those packages', () => {
    const r = dryRun([
      ...PRODUCT('0.12.0'),
      'vibase-connector-sandbox-0.11.0.tgz',
      'vibase-connector-tally-0.10.1.tgz',
      'vibase-connector-zernio-dms-0.10.0.tgz',
      'vibase-connector-outlook-0.9.4.tgz',
      'vibase-template-0.12.0.tgz',
    ])
    expect(r.status).toBe(0)
    const publishes = r.stdout.split('\n').filter((l) => /\) npm publish/.test(l))
    expect(publishes.map((l) => /\) npm publish (\S+)/.exec(l)![1])).toEqual([
      'vibase-sdk-0.12.0.tgz',
      'vibase-automation-0.12.0.tgz',
      'vibase-connector-0.12.0.tgz',
      'vibase-connector-sandbox-0.11.0.tgz',
      'vibase-connector-tally-0.10.1.tgz',
      'vibase-connector-zernio-dms-0.10.0.tgz',
      'vibase-connector-outlook-0.9.4.tgz',
      'vibase-cli-0.12.0.tgz',
      'vibase-server-d1-0.12.0.tgz',
    ])
    expect(r.stdout).toMatch(
      /wait up to .* for the registry to show @vibase\/sdk, @vibase\/automation, @vibase\/connector, @vibase\/connector-sandbox, @vibase\/connector-tally, @vibase\/connector-zernio-dms, @vibase\/connector-outlook, @vibase\/cli, @vibase\/server-d1/,
    )
  })
  it('publish-release --dry-run for a release carrying no connector publishes five packages and says so', () => {
    const r = dryRun([...PRODUCT('0.12.0'), 'vibase-template-0.12.0.tgz'])
    expect(r.status).toBe(0)
    expect(r.stdout.split('\n').filter((l) => /\) npm publish/.test(l))).toHaveLength(5)
    expect(r.stdout).toMatch(/no connector carried/)
    expect(r.stdout).not.toMatch(/connector-(sandbox|tally|zernio-dms|outlook)/)
  })
  it('publish-release refuses a listed tarball whose bytes do not match', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1117-rel-'))
    roots.push(dir)
    const sums = PRODUCT('0.12.0').map((f) => {
      writeFileSync(join(dir, f), f)
      return `${f.includes('-sdk-') ? 'c'.repeat(64) : createHash('sha256').update(f).digest('hex')}  ${f}`
    })
    writeFileSync(join(dir, 'SHA256SUMS'), `${sums.join('\n')}\n`)
    const r = spawnSync('node', [join(SCRIPTS, 'publish-release.mjs'), '0.12.0', '--dry-run', '--from', dir], {
      encoding: 'utf8',
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/does not match SHA256SUMS/)
  })
})
