// `release:check`'s arguments and its SHA256SUMS step ([[OPS709]] D7): pure enough to unit-test without running the whole check.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { OUTLOOK, SANDBOX, TALLY, ZERNIO_DMS, tarballName, type InstallableConnector } from './connector-packages.js'
import { ReleaseRefusal } from './errors.js'
import { UNCARRIED_DIR, verifySums } from './pack.js'

export const CHECK_USAGE =
  'usage: release:check [<cli tarball> <server tarball> <sdk tarball> <automation tarball> <connector tarball> <sandbox tarball> <tally tarball> <zernio-dms tarball> <outlook tarball>]'

/** A wrong number of tarball arguments: the script prints the usage line and exits 2, before any work. */
export class CheckUsageError extends ReleaseRefusal {}

export interface CheckTarballs {
  client: string
  server: string
  sdk: string
  automation: string
  connector: string
  sandbox: string
  tally: string
  zernioDms: string
  outlook: string
}

/** Zero arguments: the nine tarballs `release:build` wrote in `dist` (a connector the release does not carry is in `dist/uncarried`, at its own version); nine: cli, server, sdk, automation, connector, sandbox, tally, zernio-dms, outlook, in that order. Any other count is a usage error. */
export function resolveCheckArgs(
  args: string[],
  dist: string,
  version: string,
  connectorVersions: Record<InstallableConnector['key'], string>,
): CheckTarballs {
  const connectorTarball = (c: InstallableConnector): string => {
    const beside = join(dist, tarballName(c, connectorVersions[c.key]))
    return existsSync(beside) ? beside : join(dist, UNCARRIED_DIR, tarballName(c, connectorVersions[c.key]))
  }
  if (args.length === 0)
    return {
      client: join(dist, `vibase-cli-${version}.tgz`),
      server: join(dist, `vibase-server-d1-${version}.tgz`),
      sdk: join(dist, `vibase-sdk-${version}.tgz`),
      automation: join(dist, `vibase-automation-${version}.tgz`),
      connector: join(dist, `vibase-connector-${version}.tgz`),
      sandbox: connectorTarball(SANDBOX),
      tally: connectorTarball(TALLY),
      zernioDms: connectorTarball(ZERNIO_DMS),
      outlook: connectorTarball(OUTLOOK),
    }
  if (args.length === 9)
    return {
      client: args[0]!,
      server: args[1]!,
      sdk: args[2]!,
      automation: args[3]!,
      connector: args[4]!,
      sandbox: args[5]!,
      tally: args[6]!,
      zernioDms: args[7]!,
      outlook: args[8]!,
    }
  throw new CheckUsageError(CHECK_USAGE)
}

/** When the five product tarballs sit beside a `SHA256SUMS` it must match everything it lists and every tarball beside it (the connectors the release carries are among them; one it does not carry is in `dist/uncarried` and is not listed); a hand-repacked copy elsewhere is not verified: `null`. Returns the log line. */
export function verifyBesideSums(t: CheckTarballs): string | null {
  const dirs = new Set([t.client, t.server, t.sdk, t.automation, t.connector].map((f) => dirname(resolve(f))))
  if (dirs.size !== 1) return null
  const dir = [...dirs][0]!
  if (!existsSync(join(dir, 'SHA256SUMS'))) return null
  const bad = verifySums(dir)
  if (bad.length > 0) throw new ReleaseRefusal(`SHA256SUMS does not match the tarballs: ${bad.join(', ')}`)
  return 'SHA256SUMS ok: every tarball it lists and every tarball beside it (the connectors not carried by this release sit in dist/uncarried)'
}

/** The child environment of an npm install or an installed binary: the user's PATH and HOME, nothing the repo's pnpm run exported (npm_*, pnpm_*). */
export const cleanEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(npm_|pnpm_|NPM_|PNPM_|INIT_CWD|CLOUDFLARE_|CLERK_)/.test(k)),
  )

export const sh = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = cleanEnv()) =>
  execFileSync(cmd, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
