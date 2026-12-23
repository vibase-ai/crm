// [[OPS237]] D1/D25: the version source (the two workspace packages), the changesets config, and `changeset version` over a scratch copy.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ReleaseRefusal } from './errors.js'
import { INSTALLABLE_CONNECTORS } from './connector-packages.js'
import { readConnectorVersions, readReleaseVersion, VERSION_PACKAGES } from './version.js'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  roots.push(d)
  return d
}

// A scratch workspace holding the package.json of each given directory (null: absent). The product version is the fixed group's: cli, server-d1, sdk, automation and connector (CHN1117 D8).
const FIVE = ['cli', 'server-d1', 'sdk', 'automation', 'connector'] as const
const workspace = (pkgs: Partial<Record<string, Record<string, unknown> | null>>) => {
  const root = tmp('ops237-ver-')
  for (const [dir, pkg] of Object.entries(pkgs)) {
    if (pkg === null || pkg === undefined) continue
    mkdirSync(join(root, 'packages', dir), { recursive: true })
    writeFileSync(join(root, 'packages', dir, 'package.json'), JSON.stringify(pkg))
  }
  return root
}
/** All five at `v` (or at the version given for one of them), plus any extra directories. */
const five = (v: string, over: Partial<Record<string, Record<string, unknown> | null>> = {}) =>
  workspace({ ...Object.fromEntries(FIVE.map((d) => [d, { name: `@vibase/${d}`, version: v }])), ...over })

describe('the version reader (D1, CHN1117 D8)', () => {
  it('returns the version the fixed-group packages share', () => {
    expect(readReleaseVersion(five('0.3.1'))).toBe('0.3.1')
  })
  it('accepts a prerelease version they share', () => {
    expect(readReleaseVersion(five('0.4.0-rc.0'))).toBe('0.4.0-rc.0')
  })
  it.each(FIVE)('refuses when packages/%s has no version, or is missing, naming it', (dir) => {
    expect(() => readReleaseVersion(five('0.1.0', { [dir]: { name: 'x' } }))).toThrow(
      new RegExp(`packages/${dir}/package\\.json`),
    )
    expect(() => readReleaseVersion(five('0.1.0', { [dir]: { version: '' } }))).toThrow(ReleaseRefusal)
    expect(() => readReleaseVersion(five('0.1.0', { [dir]: null }))).toThrow(
      new RegExp(`packages/${dir}/package\\.json`),
    )
  })
  it('refuses when two of them differ, naming each and its version', () => {
    const f = () => readReleaseVersion(five('0.3.0', { sdk: { version: '0.2.0' }, automation: { version: '0.1.0' } }))
    for (const re of [/0\.3\.0/, /0\.2\.0/, /0\.1\.0/, /packages\/sdk/, /packages\/automation/]) expect(f).toThrow(re)
    expect(f).toThrow(ReleaseRefusal)
  })
  it('accepts connectors at versions other than the product version (CHN1117 D8)', () => {
    expect(
      readReleaseVersion(
        five('0.10.0', {
          'connector-sandbox': { version: '0.10.0' },
          'connector-tally': { version: '0.10.3' },
        }),
      ),
    ).toBe('0.10.0')
    expect(readReleaseVersion(five('0.12.0', { 'connector-tally': { version: '0.10.0' } }))).toBe('0.12.0')
  })
  it('the real repository has one version in the fixed group', () => {
    expect(readReleaseVersion(REPO)).toMatch(/^\d+\.\d+\.\d+/)
  })
})

describe("an installable connector's own version (CHN1117 D8)", () => {
  it('reads each connector from its own manifest, whatever the product version is', () => {
    const root = five('0.12.0', {
      'connector-sandbox': { version: '0.11.0' },
      'connector-tally': { version: '0.10.2' },
      'connector-zernio-dms': { version: '0.10.1' },
      'connector-outlook': { version: '0.10.4' },
    })
    expect(readConnectorVersions(root)).toEqual({
      sandbox: '0.11.0',
      tally: '0.10.2',
      'zernio-dms': '0.10.1',
      outlook: '0.10.4',
    })
  })
  it('refuses a missing manifest or a missing version, naming the file', () => {
    expect(() => readConnectorVersions(five('0.1.0', { 'connector-sandbox': { version: '0.1.0' } }))).toThrow(
      /packages\/connector-tally\/package\.json/,
    )
    expect(() =>
      readConnectorVersions(
        five('0.1.0', { 'connector-sandbox': { version: '0.1.0' }, 'connector-tally': { version: '0.1.0' } }),
      ),
    ).toThrow(/packages\/connector-zernio-dms\/package\.json/)
    expect(() =>
      readConnectorVersions(
        five('0.1.0', {
          'connector-sandbox': { version: '0.1.0' },
          'connector-tally': { version: '0.1.0' },
          'connector-zernio-dms': { version: '0.1.0' },
        }),
      ),
    ).toThrow(/packages\/connector-outlook\/package\.json/)
    expect(() =>
      readConnectorVersions(
        five('0.1.0', {
          'connector-sandbox': { name: 'x' },
          'connector-tally': { version: '0.1.0' },
          'connector-zernio-dms': { version: '0.1.0' },
          'connector-outlook': { version: '0.1.0' },
        }),
      ),
    ).toThrow(/packages\/connector-sandbox\/package\.json/)
  })
  it('the real repository gives each connector a version', () => {
    for (const v of Object.values(readConnectorVersions(REPO))) expect(v).toMatch(/^\d+\.\d+\.\d+/)
  })
})

const pkgDirs = (root: string) =>
  readdirSync(join(root, 'packages')).filter((d) => existsSync(join(root, 'packages', d, 'package.json')))
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Record<string, any>
const workspaceNames = (root: string) =>
  pkgDirs(root)
    .map((d) => json(join(root, 'packages', d, 'package.json')).name as string)
    .sort()

const connectorNames = INSTALLABLE_CONNECTORS.map((c) => c.name as string)
const fixedNames = (root: string): string[] =>
  VERSION_PACKAGES.map((d) => json(join(root, d, 'package.json')).name as string).sort()

/** What is wrong with the changesets configuration of a repository root ([[OPS237]] D25, [[DX991]] D13, [[CHN1117]] D2). Properties, never a roster: the group is the packages the version reader reads, a connector is outside it and not ignored, every other workspace package is ignored. */
export function configProblems(root: string): string[] {
  const out: string[] = []
  const c = json(join(root, '.changeset', 'config.json'))
  const group = [...((c.fixed ?? [[]])[0] ?? [])].sort() as string[]
  if (!Array.isArray(c.fixed) || c.fixed.length !== 1)
    out.push(`fixed must be exactly one group, found ${JSON.stringify(c.fixed)}`)
  if (JSON.stringify(group) !== JSON.stringify(fixedNames(root)))
    out.push(
      `the fixed group is ${JSON.stringify(group)}, expected the packages the release version is read from: ${JSON.stringify(fixedNames(root))}`,
    )
  for (const n of connectorNames) {
    if (group.includes(n)) out.push(`${n} is an installable connector and must not be in the fixed group`)
    if ((c.ignore ?? []).includes(n)) out.push(`${n} must be versioned, not ignored`)
  }
  // Everything ignored is a workspace package outside the group (not "ignore is exactly the others": a private package left unignored is harmless, since only a changeset naming a package versions it).
  const names = workspaceNames(root)
  for (const n of c.ignore ?? [])
    if (!names.includes(n)) out.push(`ignore names ${n}, which is not a workspace package`)
    else if (group.includes(n)) out.push(`${n} is in the fixed group and ignored`)
  if (JSON.stringify(c.privatePackages) !== JSON.stringify({ version: true, tag: false }))
    out.push('privatePackages must be { version: true, tag: false }')
  if (c.baseBranch !== 'main') out.push('baseBranch must be main')
  if (c.commit !== false) out.push('commit must be false')
  for (const d of [
    ...VERSION_PACKAGES.map((p) => p.replace('packages/', '')),
    ...INSTALLABLE_CONNECTORS.map((k) => k.dir),
  ])
    if (json(join(root, 'packages', d, 'package.json')).private !== true)
      out.push(`packages/${d} must be private: true`)
  // CHN1117 D2: the kit is a build-and-test dependency of a connector, so changesets never carries a kit bump over to it.
  for (const k of INSTALLABLE_CONNECTORS) {
    const pkg = json(join(root, 'packages', k.dir, 'package.json'))
    if (
      pkg.dependencies?.['@vibase/connector'] !== undefined ||
      pkg.peerDependencies?.['@vibase/connector'] !== undefined
    )
      out.push(
        `packages/${k.dir} holds the kit in dependencies or peerDependencies: changesets would bump it with the kit`,
      )
    if (pkg.devDependencies?.['@vibase/connector'] !== 'workspace:*')
      out.push(`packages/${k.dir} must hold the kit in devDependencies as workspace:*`)
  }
  return out
}

const START = '0.1.0'
const BUMPED = '0.1.1'

/** Copies the workspace manifests and the changesets config to a scratch git repository, runs the real `changeset version` over it, returns each package.json's version afterwards and the files that changed. By default the scratch starts every released package at START with one fixture patch changeset naming `changesetPackage`; `repoChangesets` keeps the repository's own versions and pending changesets instead. */
export function scratchVersion(
  mutate: (c: Record<string, any>) => void = () => {},
  changesetPackage = '@vibase/server-d1',
  repoChangesets = false,
): {
  versions: Record<string, string | undefined>
  changed: string[]
} {
  const dir = tmp('ops237-scratch-')
  // By default only the config: the repository's own pending changesets (a `minor` one among them, OPS249) must not decide the bump the fixture changeset is expected to produce.
  if (repoChangesets) cpSync(join(REPO, '.changeset'), join(dir, '.changeset'), { recursive: true })
  else {
    mkdirSync(join(dir, '.changeset'), { recursive: true })
    cpSync(join(REPO, '.changeset', 'config.json'), join(dir, '.changeset', 'config.json'))
  }
  for (const f of ['package.json', 'pnpm-workspace.yaml']) cpSync(join(REPO, f), join(dir, f))
  for (const d of pkgDirs(REPO)) {
    mkdirSync(join(dir, 'packages', d), { recursive: true })
    cpSync(join(REPO, 'packages', d, 'package.json'), join(dir, 'packages', d, 'package.json'))
  }
  // The scratch copy starts from a pinned version, not the repository's: the tests prove the group's behaviour, so they must not depend on where the release is.
  if (!repoChangesets)
    for (const d of [
      ...VERSION_PACKAGES.map((p) => p.replace('packages/', '')),
      ...INSTALLABLE_CONNECTORS.map((k) => k.dir),
    ]) {
      const f = join(dir, 'packages', d, 'package.json')
      writeFileSync(f, JSON.stringify({ ...json(f), version: START }))
    }
  const cfg = json(join(dir, '.changeset', 'config.json'))
  mutate(cfg)
  writeFileSync(join(dir, '.changeset', 'config.json'), JSON.stringify(cfg))
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'scratch')
  if (!repoChangesets)
    writeFileSync(join(dir, '.changeset', 'fixture.md'), `---\n"${changesetPackage}": patch\n---\n\nfixture\n`)
  execFileSync(join(REPO, 'node_modules', '.bin', 'changeset'), ['version'], {
    cwd: dir,
    stdio: 'pipe',
    env: { ...process.env, CI: '1' },
  })
  const changed = git('status', '--porcelain', '-uall')
    .toString()
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((f) => !f.startsWith('.changeset/'))
  const versions: Record<string, string | undefined> = {}
  for (const d of pkgDirs(dir)) {
    const p = json(join(dir, 'packages', d, 'package.json'))
    versions[p.name] = p.version
  }
  return { versions, changed }
}

const touched = (changed: string[]) => changed.filter((f) => f.endsWith('package.json')).sort()

describe('the changesets configuration (D25, CHN1117 D2)', () => {
  it('the fixed group is the packages the release version is read from, the connectors are outside it and versioned, the packages ignored are others', () => {
    expect(configProblems(REPO)).toEqual([])
  })
  const copyRepo = (mutatePkg: (dir: string, p: Record<string, any>) => void = () => {}) => {
    const root = tmp('ops693-cfg-')
    cpSync(join(REPO, '.changeset'), join(root, '.changeset'), { recursive: true })
    for (const d of pkgDirs(REPO)) {
      mkdirSync(join(root, 'packages', d), { recursive: true })
      const p = json(join(REPO, 'packages', d, 'package.json'))
      mutatePkg(d, p)
      writeFileSync(join(root, 'packages', d, 'package.json'), JSON.stringify(p))
    }
    return root
  }
  it('mutation: a package out of the group, or a connector in it or in ignore, is reported', () => {
    const [kit, sandbox] = ['@vibase/connector', '@vibase/connector-sandbox']
    for (const mutate of [
      (c: Record<string, any>) => c.ignore.push('@vibase/sdk'),
      (c: Record<string, any>) => c.ignore.push(kit),
      (c: Record<string, any>) => c.ignore.push(sandbox),
      (c: Record<string, any>) => c.fixed[0].push(sandbox),
      (c: Record<string, any>) => c.fixed[0].push('@vibase/connector-tally'),
      (c: Record<string, any>) => (c.fixed[0] = c.fixed[0].filter((n: string) => n !== '@vibase/sdk')),
      (c: Record<string, any>) => (c.fixed[0] = c.fixed[0].filter((n: string) => n !== kit)),
    ]) {
      const root = copyRepo()
      const f = join(root, '.changeset', 'config.json')
      const c = json(f)
      mutate(c)
      writeFileSync(f, JSON.stringify(c))
      expect(configProblems(root).length).toBeGreaterThan(0)
    }
  })
  it('mutation: private: false on one package is reported', () => {
    const root = copyRepo((d, p) => {
      if (d === 'cli') p.private = false
    })
    expect(configProblems(root).join('\n')).toMatch(/packages\/cli must be private/)
  })
  it('mutation: the kit as a dependency or a peer of a connector, or missing from its devDependencies, is reported', () => {
    for (const mutate of [
      (p: Record<string, any>) => (p.dependencies = { '@vibase/connector': 'workspace:*' }),
      (p: Record<string, any>) => (p.peerDependencies = { '@vibase/connector': '*' }),
      (p: Record<string, any>) => delete p.devDependencies['@vibase/connector'],
    ]) {
      const root = copyRepo((d, p) => {
        if (d === 'connector-tally') mutate(p)
      })
      expect(configProblems(root).join('\n')).toMatch(/connector-tally/)
    }
  })
})

describe('changeset version in a scratch copy (D25, CHN1117 D2, D3)', () => {
  const fixed = VERSION_PACKAGES.map((d) => json(join(REPO, d, 'package.json')).name as string)
  it.each(['@vibase/server-d1', '@vibase/connector', '@vibase/sdk'])(
    'a changeset on %s bumps every fixed-group package together and neither connector',
    (name) => {
      const { versions, changed } = scratchVersion(undefined, name)
      for (const n of fixed) expect(versions[n], n).toBe(BUMPED)
      for (const n of connectorNames) expect(versions[n], n).toBe(START)
      expect(touched(changed)).toEqual(VERSION_PACKAGES.map((d) => `${d}/package.json`).sort())
      expect(changed.filter((f) => /connector-(sandbox|tally|zernio-dms|outlook)/.test(f))).toEqual([])
    },
  )
  it.each(connectorNames)('a changeset naming only %s bumps that connector alone', (name) => {
    const { versions, changed } = scratchVersion(undefined, name)
    expect(versions[name]).toBe(BUMPED)
    for (const n of [...fixed, ...connectorNames.filter((c) => c !== name)]) expect(versions[n], n).toBe(START)
    expect(touched(changed)).toEqual([`packages/${name.replace('@vibase/', '')}/package.json`])
  })
  // The release build runs on the Version PR branch and the tagged commit, where `changeset version` has consumed every pending changeset and a second run fails: the check applies only while some are pending.
  const pending = readdirSync(join(REPO, '.changeset'))
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .map((f) => readFileSync(join(REPO, '.changeset', f), 'utf8'))
  it.skipIf(pending.length > 0)(
    'with no pending changeset (a release commit) each connector is already at 0.10.0 or later (D3)',
    () => {
      for (const name of connectorNames) {
        const v = json(join(REPO, 'packages', name.replace('@vibase/', ''), 'package.json')).version as string
        const [maj, min] = v.split('.').map(Number)
        expect(maj! > 0 || min! >= 10, name).toBe(true)
      }
    },
  )
  it.skipIf(pending.length === 0)(
    "the repository's pending changesets take each connector they name one minor up, and leave the others (the first release of both is 0.10.0, D3)",
    () => {
      const { versions } = scratchVersion(undefined, '', true)
      for (const name of connectorNames) {
        const now = json(join(REPO, 'packages', name.replace('@vibase/', ''), 'package.json')).version as string
        const named = pending.some((t) => new RegExp(`'${name}': minor`).test(t))
        const [maj, min] = now.split('.').map(Number)
        expect(versions[name], name).toBe(named ? `${maj}.${min! + 1}.0` : now)
        if (named && now === '0.9.0') expect(versions[name]).toBe('0.10.0')
      }
    },
  )
  it('mutation: with a connector put back in the fixed group a kit-only changeset bumps it (the check above would be red)', () => {
    const { versions } = scratchVersion((c) => c.fixed[0].push('@vibase/connector-tally'), '@vibase/connector')
    expect(versions['@vibase/connector-tally']).toBe(BUMPED)
  })
  it('mutation: with @vibase/cli dropped from the fixed group the client is left behind', () => {
    const { versions } = scratchVersion((c) => {
      c.fixed = [['@vibase/server-d1']]
    })
    expect(versions['@vibase/server-d1']).toBe(BUMPED)
    expect(versions['@vibase/cli']).toBe(START)
  })
  it('mutation: with @vibase/sdk dropped from the fixed group the SDK is left behind', () => {
    const { versions } = scratchVersion((c) => {
      c.fixed = [['@vibase/cli', '@vibase/server-d1', '@vibase/automation']]
    })
    expect(versions['@vibase/server-d1']).toBe(BUMPED)
    expect(versions['@vibase/sdk']).toBe(START)
  })
})
