// The CI side of the release ([[OPS237]] P1, P2): the tag check and the release-asset list, called by `.github/workflows/release.yml` through `scripts/ci.ts`.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tarballName, type InstallableConnector } from './connector-packages.js'
import { ReleaseRefusal } from './errors.js'
import { UNCARRIED_DIR } from './pack.js'

/** A connector the release carries, with its own version. */
export interface CarriedConnector {
  connector: InstallableConnector
  version: string
}

export type TagDecision = { mode: 'build-only' } | { mode: 'release'; tag: string }

const SEMVER_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * What a run is: a dispatch on a branch builds only; a run on a tag must be `v<version>` exactly (D1's version: the fixed group of `packages/cli`, `packages/server-d1`, `packages/sdk`, `packages/automation` and `packages/connector`; an installable connector has its own version, [[CHN1117]] D2) or it refuses,
 * naming both, before the gate runs. The workflow's release job runs only after this has returned `release`.
 */
export function decideTag(run: { refType?: string; refName?: string }, version: string): TagDecision {
  if (run.refType !== 'tag') return { mode: 'build-only' }
  const tag = run.refName ?? ''
  if (!SEMVER_TAG.test(tag))
    throw new ReleaseRefusal(
      `the tag ${JSON.stringify(tag)} is not v<semver>; the release version is ${version}, so the tag must be v${version}`,
    )
  if (tag !== `v${version}`)
    throw new ReleaseRefusal(
      `the tag ${tag} does not match the release version ${version} (packages/cli, packages/server-d1, packages/sdk, packages/automation and packages/connector package.json): the tag must be v${version}`,
    )
  return { mode: 'release', tag }
}

/** The files a release carries, as paths in `dist` ([[CHN1117]] D8): the five product tarballs, the connector tarballs the release carries (each at its own version), the template tarball ([[OPS784]] P5) and `SHA256SUMS`. Anything missing or extra in `dist` refuses, naming it. */
export function releaseAssets(dist: string, version: string, carried: readonly CarriedConnector[]): string[] {
  const want = [
    `vibase-cli-${version}.tgz`,
    `vibase-server-d1-${version}.tgz`,
    `vibase-sdk-${version}.tgz`,
    `vibase-automation-${version}.tgz`,
    `vibase-connector-${version}.tgz`,
    ...carried.map((k) => tarballName(k.connector, k.version)),
    `vibase-template-${version}.tgz`,
    'SHA256SUMS',
  ]
  // [[OPS784]] P5: `release:build` also leaves the staged template directory beside the tarballs (the tarball is the asset); a directory of that name is accepted here and never returned.
  const found = existsSync(dist)
    ? readdirSync(dist, { withFileTypes: true })
        .filter((e) => !((e.name === 'template' || e.name === UNCARRIED_DIR) && e.isDirectory()))
        .map((e) => e.name)
    : []
  const problems = [
    ...want.filter((f) => !found.includes(f)).map((f) => `${f} is missing`),
    ...found.filter((f) => !want.includes(f)).map((f) => `${f} is extra`),
  ]
  if (problems.length)
    throw new ReleaseRefusal(`${dist} does not hold exactly the release assets of ${version}: ${problems.join('; ')}`)
  return want.map((f) => join(dist, f))
}

/** The draft Release's notes ([[CHN1117]] D8): the product's tarballs, and the connectors this release carries by name and version, or that it carries none. */
export function releaseNotes(tag: string, carried: readonly CarriedConnector[]): string {
  const connectors =
    carried.length === 0
      ? 'No connector is carried in this release: the installed connectors keep their versions.'
      : `Connectors carried in this release: ${carried.map((k) => `${k.connector.name}@${k.version}`).join(', ')}. Any other connector keeps its version.`
  return [
    `Draft release ${tag}: the tarballs of @vibase/cli, @vibase/server-d1, @vibase/sdk, @vibase/automation and @vibase/connector, the Deploy to Cloudflare template, the connectors listed below, and SHA256SUMS, built from this tag.`,
    connectors,
    'Changes: packages/cli/CHANGELOG.md, packages/server-d1/CHANGELOG.md, packages/sdk/CHANGELOG.md, packages/automation/CHANGELOG.md and packages/connector/CHANGELOG.md at this tag, and the CHANGELOG.md of each connector carried.',
    'Check the tarballs against SHA256SUMS, then publish to npm (prepare-release prints the lines in order: SDK, automation, connector, the connectors carried, CLI, server), then update the template repository (the last step of pnpm prepare-release says how), and publish this release by hand.',
  ].join('\n\n')
}
