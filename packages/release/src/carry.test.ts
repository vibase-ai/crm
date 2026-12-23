// [[CHN1117]] D8, D9: what a release carries, and "same version, same code". Pure rules over a fake git, and the real git over a scratch repository.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertSameVersionSameCode,
  carriedOf,
  type GitView,
  gitView,
  planCarry,
  previousReleaseTag,
  publishedChanges,
} from './carry.js'
import { INSTALLABLE_CONNECTORS, OUTLOOK, SANDBOX, TALLY, ZERNIO_DMS } from './connector-packages.js'
import { ReleaseRefusal } from './errors.js'

describe('the previous release tag (D8)', () => {
  it.each([
    [['v0.8.0', 'v0.9.0', 'v0.9.1'], '0.10.0', 'v0.9.1'],
    [['v0.9.0', 'v0.10.0', 'v0.11.0'], '0.10.0', 'v0.9.0'],
    [['v0.9.0', 'v0.10.0'], '0.10.0', 'v0.9.0'],
    [['v0.2.0', 'v0.10.0', 'v0.9.0'], '0.11.0', 'v0.10.0'],
    [['v0.10.0', 'v0.11.0'], '0.10.0', null],
    [[], '0.10.0', null],
    [['nightly', 'v0.9.0-rc.0', 'latest'], '0.10.0', null],
  ])(
    '%j below %s is %s (a tag equal to or above the version is never the previous; the order is numeric)',
    (tags, version, want) => {
      expect(previousReleaseTag(tags, version)).toBe(want)
    },
  )
})

/** A fake git: `files` maps tag -> path -> text, `changed` is what differs since the tag. */
const fake = (o: { tags: string[]; at?: Record<string, Record<string, string>>; changed?: string[] }): GitView => ({
  tags: () => o.tags,
  fileAt: (tag, path) => o.at?.[tag]?.[path] ?? null,
  changedSince: (_tag, paths) => (o.changed ?? []).filter((f) => paths.some((p) => f === p || f.startsWith(`${p}/`))),
})
const manifest = (v: string) => JSON.stringify({ version: v })
const at = (
  sandbox: string | null,
  tally: string | null,
  zernio: string | null = '0.10.0',
  outlook: string | null = '0.10.0',
): Record<string, string> => ({
  ...(sandbox === null ? {} : { 'packages/connector-sandbox/package.json': manifest(sandbox) }),
  ...(tally === null ? {} : { 'packages/connector-tally/package.json': manifest(tally) }),
  ...(zernio === null ? {} : { 'packages/connector-zernio-dms/package.json': manifest(zernio) }),
  ...(outlook === null ? {} : { 'packages/connector-outlook/package.json': manifest(outlook) }),
})
const carriedNames = (g: GitView, v: string, now: Record<'sandbox' | 'tally' | 'zernio-dms' | 'outlook', string>) =>
  carriedOf(planCarry(g, v, now)).map((k) => k.connector.key)

describe('what a release carries (D8), matrix', () => {
  const NOW = { sandbox: '0.10.0', tally: '0.10.0', 'zernio-dms': '0.10.0', outlook: '0.10.0' }
  it('a connector whose version changed since the previous tag is carried', () => {
    const g = fake({ tags: ['v0.9.0'], at: { 'v0.9.0': at('0.9.0', '0.10.0') } })
    expect(carriedNames(g, '0.11.0', NOW)).toEqual(['sandbox'])
  })
  it("a connector whose version is the previous tag's is not carried", () => {
    const g = fake({ tags: ['v0.10.0'], at: { 'v0.10.0': at('0.10.0', '0.10.0') } })
    const plan = planCarry(g, '0.11.0', NOW)
    expect(carriedOf(plan)).toEqual([])
    expect(plan.previousTag).toBe('v0.10.0')
    expect(plan.connectors.map((k) => k.previousVersion)).toEqual(['0.10.0', '0.10.0', '0.10.0', '0.10.0'])
  })
  it('a package absent at the previous tag is carried', () => {
    const g = fake({ tags: ['v0.9.0'], at: { 'v0.9.0': at('0.10.0', null) } })
    expect(carriedNames(g, '0.10.0', NOW)).toEqual(['tally'])
  })
  it('the Zernio DM connector absent at the previous tag is carried, alone', () => {
    const g = fake({ tags: ['v0.9.0'], at: { 'v0.9.0': at('0.10.0', '0.10.0', null) } })
    expect(carriedNames(g, '0.10.0', NOW)).toEqual(['zernio-dms'])
  })
  it('the Outlook connector absent at the previous tag is carried, alone', () => {
    const g = fake({ tags: ['v0.9.0'], at: { 'v0.9.0': at('0.10.0', '0.10.0', '0.10.0', null) } })
    expect(carriedNames(g, '0.10.0', NOW)).toEqual(['outlook'])
  })
  it('with no previous tag every connector is carried (the empty state)', () => {
    expect(carriedNames(fake({ tags: [] }), '0.10.0', NOW)).toEqual(['sandbox', 'tally', 'zernio-dms', 'outlook'])
    expect(carriedNames(fake({ tags: ['v0.10.0', 'v0.11.0'] }), '0.10.0', NOW)).toEqual([
      'sandbox',
      'tally',
      'zernio-dms',
      'outlook',
    ])
  })
  it('a tag above or equal to the version is never read as the previous one', () => {
    const g = fake({
      tags: ['v0.10.0', 'v0.12.0'],
      at: { 'v0.10.0': at('0.10.0', '0.10.0'), 'v0.12.0': at('0.10.0', '0.10.0') },
    })
    // against 0.10.0: no tag below it, so both carried, although the tags at or above hold the same versions
    expect(carriedNames(g, '0.10.0', NOW)).toEqual(['sandbox', 'tally', 'zernio-dms', 'outlook'])
  })
  it('the carried connectors keep the publish order of the list', () => {
    expect(carriedNames(fake({ tags: [] }), '0.10.0', NOW)).toEqual(INSTALLABLE_CONNECTORS.map((c) => c.key))
  })
})

describe('what a connector publishes (D9)', () => {
  it('is its non-test src and its README, and nothing else', () => {
    const files = [
      'packages/connector-tally/src/index.ts',
      'packages/connector-tally/src/sub/helper.ts',
      'packages/connector-tally/src/tally.test.ts',
      'packages/connector-tally/src/types.typecheck.ts',
      'packages/connector-tally/README.md',
      'packages/connector-tally/package.json',
      'packages/connector-tally/vitest.config.ts',
      'packages/connector-sandbox/src/index.ts',
    ]
    expect(publishedChanges(TALLY, files)).toEqual([
      'packages/connector-tally/src/index.ts',
      'packages/connector-tally/src/sub/helper.ts',
      'packages/connector-tally/README.md',
    ])
  })
})

describe('same version, same code (D9), matrix', () => {
  const SAME = at('0.10.0', '0.10.0')
  const NOW = { sandbox: '0.10.0', tally: '0.10.0', 'zernio-dms': '0.10.0', outlook: '0.10.0' }
  const check = (
    changed: string[],
    opts: { tags?: string[]; now?: typeof NOW; before?: Record<string, string> } = {},
  ) => {
    const g = fake({ tags: opts.tags ?? ['v0.10.0'], at: { 'v0.10.0': opts.before ?? SAME }, changed })
    assertSameVersionSameCode(g, planCarry(g, '0.11.0', opts.now ?? NOW))
  }
  it('refuses an unchanged version with a changed src file, naming the connector, the file and the changeset fix', () => {
    expect(() => check(['packages/connector-tally/src/index.ts'])).toThrow(ReleaseRefusal)
    expect(() => check(['packages/connector-tally/src/index.ts'])).toThrow(/@vibase\/connector-tally/)
    expect(() => check(['packages/connector-tally/src/index.ts'])).toThrow(/packages\/connector-tally\/src\/index\.ts/)
    expect(() => check(['packages/connector-tally/src/index.ts'])).toThrow(
      /add a changeset for @vibase\/connector-tally/,
    )
  })
  it('refuses an unchanged Zernio DM version with a changed src file, naming the package', () => {
    expect(() => check(['packages/connector-zernio-dms/src/handle.ts'])).toThrow(
      /add a changeset for @vibase\/connector-zernio-dms/,
    )
  })
  it('refuses an unchanged Outlook version with a changed src file, naming the package', () => {
    expect(() => check(['packages/connector-outlook/src/send.ts'])).toThrow(
      /add a changeset for @vibase\/connector-outlook/,
    )
  })
  it('refuses an unchanged version with a changed README', () => {
    expect(() => check(['packages/connector-sandbox/README.md'])).toThrow(/@vibase\/connector-sandbox.*README\.md/)
  })
  it('names every connector it refuses', () => {
    expect(() => check(['packages/connector-sandbox/README.md', 'packages/connector-tally/src/index.ts'])).toThrow(
      /sandbox.*tally/,
    )
  })
  it('passes when only a test file, the manifest or another package changed', () => {
    expect(() =>
      check([
        'packages/connector-tally/src/tally.test.ts',
        'packages/connector-tally/package.json',
        'packages/connector-sandbox/src/sandbox.test.ts',
        'packages/connector/src/index.ts',
      ]),
    ).not.toThrow()
  })
  it('passes when the version changed, even with changed code', () => {
    expect(() => check(['packages/connector-tally/src/index.ts'], { before: at('0.10.0', '0.9.0') })).not.toThrow()
  })
  it('passes when the package was absent at the previous tag', () => {
    expect(() => check(['packages/connector-tally/src/index.ts'], { before: at('0.10.0', null) })).not.toThrow()
  })
  it('passes when there is no previous tag', () => {
    expect(() => check(['packages/connector-tally/src/index.ts'], { tags: [] })).not.toThrow()
  })
  // The absence mutation: without the guard the refusal case is not refused. Here the mutant is a plan that claims the connector is carried, which is what the guard's `carried` skip would do if it fired for every connector.
  it('mutation: when every connector is read as carried the unchanged-version case is not refused', () => {
    const g = fake({ tags: ['v0.10.0'], at: { 'v0.10.0': SAME }, changed: ['packages/connector-tally/src/index.ts'] })
    const plan = planCarry(g, '0.11.0', NOW)
    expect(() => assertSameVersionSameCode(g, plan)).toThrow(ReleaseRefusal)
    expect(() =>
      assertSameVersionSameCode(g, { ...plan, connectors: plan.connectors.map((k) => ({ ...k, carried: true })) }),
    ).not.toThrow()
  })
})

describe('the real git', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1117-git-'))
    roots.push(dir)
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' })
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
    git('init', '-q')
    return { dir, git, put }
  }
  it('reads the tags, a file at a tag (null when absent) and the paths changed since', () => {
    const { dir, git, put } = repo()
    put('packages/connector-tally/package.json', manifest('0.10.0'))
    put('packages/connector-tally/src/index.ts', 'export {}\n')
    put('packages/connector-tally/src/index.test.ts', 'x\n')
    git('add', '-A')
    git('commit', '-qm', 'one')
    git('tag', 'v0.10.0')
    put('packages/connector-tally/src/index.ts', 'export const a = 1\n')
    put('packages/connector-tally/src/index.test.ts', 'y\n')
    git('add', '-A')
    git('commit', '-qm', 'two')
    const g = gitView(dir)
    expect(g.tags()).toEqual(['v0.10.0'])
    expect(g.fileAt('v0.10.0', 'packages/connector-tally/package.json')).toBe(manifest('0.10.0'))
    expect(g.fileAt('v0.10.0', 'packages/connector-sandbox/package.json')).toBeNull()
    expect(g.changedSince('v0.10.0', ['packages/connector-tally/src']).sort()).toEqual([
      'packages/connector-tally/src/index.test.ts',
      'packages/connector-tally/src/index.ts',
    ])
    // the whole rule over the real git: Tally is unchanged in version, its src changed
    const plan = planCarry(g, '0.11.0', {
      sandbox: '0.11.0',
      tally: '0.10.0',
      'zernio-dms': '0.10.0',
      outlook: '0.10.0',
    })
    expect(plan.previousTag).toBe('v0.10.0')
    // the Zernio DM and Outlook manifests are not in this repo's tag: absent at the tag, so carried
    expect(carriedOf(plan).map((k) => k.connector)).toEqual([SANDBOX, ZERNIO_DMS, OUTLOOK])
    expect(() => assertSameVersionSameCode(g, plan)).toThrow(/@vibase\/connector-tally/)
  })
  it('sees an uncommitted change to a tracked file (what a build packs)', () => {
    const { dir, git, put } = repo()
    put('packages/connector-tally/README.md', 'a\n')
    git('add', '-A')
    git('commit', '-qm', 'one')
    git('tag', 'v0.1.0')
    put('packages/connector-tally/README.md', 'b\n')
    expect(gitView(dir).changedSince('v0.1.0', ['packages/connector-tally/README.md'])).toEqual([
      'packages/connector-tally/README.md',
    ])
  })
})
