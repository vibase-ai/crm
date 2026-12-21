// What a release carries ([[CHN1117]] D8, D9). One release builds and checks every installable connector, but carries (assets, `SHA256SUMS`, publish lines, notes) only a connector whose version differs from its version at the
// previous release tag, or that was not there. Git, not npm, decides what is new, so the build stays offline. And a connector whose version did not change must not have changed in a file it publishes (D9): an unchanged
// version always means unchanged code, so `release:check` of the tag's source checks the published connector.
import { execFileSync } from 'node:child_process'
import { INSTALLABLE_CONNECTORS, type InstallableConnector } from './connector-packages.js'
import { ReleaseRefusal } from './errors.js'

/** The three questions the release asks of git, so the rules are testable without a repository. */
export interface GitView {
  /** Every tag of the repository. */
  tags(): string[]
  /** The text of `path` at `tag`, or `null` when the file is not there. */
  fileAt(tag: string, path: string): string | null
  /** The paths under `paths` that differ between `tag` and the working tree (uncommitted tracked changes included: they are what a build packs). */
  changedSince(tag: string, paths: string[]): string[]
}

const TAG = /^v(\d+)\.(\d+)\.(\d+)$/
const core = (v: string): [number, number, number] | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
const compare = (a: [number, number, number], b: [number, number, number]): number =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/** The highest `v<x.y.z>` tag strictly below `version`; a tag equal to or above it is never the previous release. `null` when there is none. */
export function previousReleaseTag(tags: readonly string[], version: string): string | null {
  const here = core(version)
  if (!here) return null
  let best: { tag: string; v: [number, number, number] } | null = null
  for (const tag of tags) {
    const m = TAG.exec(tag)
    if (!m) continue
    const v: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (compare(v, here) >= 0) continue
    if (best === null || compare(v, best.v) > 0) best = { tag, v }
  }
  return best?.tag ?? null
}

export interface ConnectorCarry {
  connector: InstallableConnector
  /** This release's version of the connector (its own). */
  version: string
  /** Its version at the previous release tag; `null` when there is no previous tag or the package was not there. */
  previousVersion: string | null
  carried: boolean
}
export interface CarryPlan {
  previousTag: string | null
  connectors: ConnectorCarry[]
}

const versionAt = (git: GitView, tag: string, c: InstallableConnector): string | null => {
  const text = git.fileAt(tag, `packages/${c.dir}/package.json`)
  if (text === null) return null
  try {
    const v = (JSON.parse(text) as { version?: unknown }).version
    return typeof v === 'string' && v !== '' ? v : null
  } catch {
    return null
  }
}

/** D8: each connector, and whether this release carries it: its version differs from the previous release tag's, or it is absent there (and with no previous tag, every connector is carried). */
export function planCarry(
  git: GitView,
  releaseVersion: string,
  connectorVersions: Record<InstallableConnector['key'], string>,
): CarryPlan {
  const previousTag = previousReleaseTag(git.tags(), releaseVersion)
  return {
    previousTag,
    connectors: INSTALLABLE_CONNECTORS.map((connector) => {
      const version = connectorVersions[connector.key]
      const previousVersion = previousTag === null ? null : versionAt(git, previousTag, connector)
      return { connector, version, previousVersion, carried: previousVersion !== version }
    }),
  }
}

/** The carried connectors of a plan, in publish order. */
export const carriedOf = (plan: CarryPlan): ConnectorCarry[] => plan.connectors.filter((c) => c.carried)

/** D9: the changed paths that a connector publishes: its non-test `src/` files and its `README.md` (a test file or a typecheck-only file is not packed). */
export function publishedChanges(c: InstallableConnector, changed: readonly string[]): string[] {
  return changed.filter(
    (f) =>
      f === `packages/${c.dir}/README.md` ||
      (f.startsWith(`packages/${c.dir}/src/`) && !/\.(test|typecheck)\.[cm]?tsx?$/.test(f)),
  )
}

/** D9: refuses when a connector's version is the one it had at the previous release tag but a file it publishes changed since, naming the connector, the files and the way out. */
export function assertSameVersionSameCode(git: GitView, plan: CarryPlan): void {
  if (plan.previousTag === null) return
  const problems: string[] = []
  for (const k of plan.connectors) {
    if (k.carried) continue
    const changed = publishedChanges(
      k.connector,
      git.changedSince(plan.previousTag, [`packages/${k.connector.dir}/src`, `packages/${k.connector.dir}/README.md`]),
    )
    if (changed.length > 0)
      problems.push(
        `${k.connector.name} is still ${k.version} (its version at ${plan.previousTag}) but ${changed.join(', ')} changed since: add a changeset for ${k.connector.name} so the release carries it`,
      )
  }
  if (problems.length > 0) throw new ReleaseRefusal(problems.join('; '))
}

/** The real git: `git tag --list`, `git show <tag>:<path>`, `git diff --name-only <tag> -- <paths>`. */
export function gitView(cwd: string): GitView {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  return {
    tags: () => git('tag', '--list').split('\n').filter(Boolean),
    fileAt: (tag, path) => {
      try {
        return git('show', `${tag}:${path}`)
      } catch {
        return null
      }
    },
    changedSince: (tag, paths) =>
      git('diff', '--name-only', tag, '--', ...paths)
        .split('\n')
        .filter(Boolean),
  }
}
