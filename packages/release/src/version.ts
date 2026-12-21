// The product version ([[OPS210]] D1, [[OPS237]] D25, [[CHN1117]] D1, D8): the `version` of the workspace packages of the changesets fixed group, `packages/cli` (`@vibase/cli`),
// `packages/server-d1` (`@vibase/server-d1`), `packages/sdk` (`@vibase/sdk`, [[OPS693]]), `packages/automation` (`@vibase/automation`, [[DX991]] D13) and `packages/connector` (`@vibase/connector`, [[CHN1066]] D4). Only `changeset version` writes them. `release:build` reads them here and refuses when any is missing or they differ.
// An installable connector (the sandbox, Tally) is not in the group: its version is its own, read by `readConnectorVersions` ([[CHN1117]] D2).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { INSTALLABLE_CONNECTORS, type InstallableConnector } from './connector-packages.js'
import { ReleaseRefusal } from './errors.js'

export const VERSION_PACKAGES = [
  'packages/cli',
  'packages/server-d1',
  'packages/sdk',
  'packages/automation',
  'packages/connector',
] as const

export function readReleaseVersion(repoRoot: string): string {
  const found = VERSION_PACKAGES.map((dir) => {
    const file = `${dir}/package.json`
    let version: unknown
    try {
      version = (JSON.parse(readFileSync(join(repoRoot, file), 'utf8')) as { version?: unknown }).version
    } catch {
      throw new ReleaseRefusal(
        `${file} is missing or unreadable: the release version is the version of ${VERSION_PACKAGES.map((d) => `${d}/package.json`).join(', ')}`,
      )
    }
    if (typeof version !== 'string' || version === '')
      throw new ReleaseRefusal(
        `${file} has no version: the release version is the version of ${VERSION_PACKAGES.map((d) => `${d}/package.json`).join(', ')} (changesets writes it)`,
      )
    return { file, version }
  })
  if (new Set(found.map((f) => f.version)).size > 1)
    throw new ReleaseRefusal(
      `${found.map((f) => `${f.file} is at ${f.version}`).join(', ')}: they are one fixed group and must be equal (run changeset version)`,
    )
  return found[0]!.version
}

/** [[CHN1117]] D8: each installable connector's own version, read from its workspace manifest; refuses a missing or empty one, naming the file. */
export function readConnectorVersions(repoRoot: string): Record<InstallableConnector['key'], string> {
  const out: Partial<Record<InstallableConnector['key'], string>> = {}
  for (const c of INSTALLABLE_CONNECTORS) {
    const file = `packages/${c.dir}/package.json`
    let version: unknown
    try {
      version = (JSON.parse(readFileSync(join(repoRoot, file), 'utf8')) as { version?: unknown }).version
    } catch {
      throw new ReleaseRefusal(`${file} is missing or unreadable: it holds ${c.name}'s own version`)
    }
    if (typeof version !== 'string' || version === '')
      throw new ReleaseRefusal(`${file} has no version: it holds ${c.name}'s own version (changesets writes it)`)
    out[c.key] = version
  }
  return out as Record<InstallableConnector['key'], string>
}
