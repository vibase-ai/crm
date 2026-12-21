// The installable-connector steps of `release:check` ([[CHN1071]] D4, D6; [[API1099]] D34): the `@vibase/connector-<key>` tarball is extracted, scanned and laid out, installed WITH the kit tarball (its one dependency, at the same version) into its own
// empty directory outside the repo, and loaded in Node from a consumer. Its composition into the instance Worker, and its run in workerd, are the check's composed-deploy steps (`scripts/check.ts`).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sh } from './check-lib.js'
import type { InstallableConnector } from './connector-packages.js'
import { ReleaseRefusal } from './errors.js'
import { assertNoForbidden } from './forbidden.js'
import { assertInstallableConnectorLayout } from './layout.js'

/** The installed set must be exactly the kit and the package (dot entries, npm's own, are ignored); empty means nothing else was pulled in. */
export function installableInstalledProblems(c: InstallableConnector, modulesDir: string): string[] {
  const out: string[] = []
  const own = c.name.replace('@vibase/', '')
  const top = existsSync(modulesDir) ? readdirSync(modulesDir).filter((n) => !n.startsWith('.')) : []
  for (const n of top) {
    if (n !== '@vibase') out.push(`the install holds the package ${n}, expected only @vibase/connector and ${c.name}`)
    else
      for (const s of readdirSync(join(modulesDir, n)))
        if (s !== 'connector' && s !== own)
          out.push(`the install holds the package @vibase/${s}, expected only @vibase/connector and ${c.name}`)
  }
  for (const want of ['connector', own])
    if (!existsSync(join(modulesDir, '@vibase', want))) out.push(`the install does not hold @vibase/${want}`)
  // CHN1117 D4: the kit is a peer, so there is one copy in the folder, the instance's: none nested under the connector.
  if (existsSync(join(modulesDir, '@vibase', own, 'node_modules', '@vibase', 'connector')))
    out.push(`${c.name} holds its own copy of @vibase/connector: the kit is a peer dependency, one copy in the folder`)
  return out
}

/** What a package's runtime check holds: a consumer script that prints one JSON line, and the judgement of that line. */
export interface InstallableConsumer {
  /** An ES module run in the install directory; its last output line is the JSON the judge reads. */
  script: string
  /** The reason the printed line is wrong, or `null` when the package behaves as its decision says. */
  judge(ran: Record<string, unknown>): string | null
  /** The log line of a passing run. */
  passed: string
}

export function checkInstallableConnectorTarball(
  c: InstallableConnector,
  o: {
    tarball: string
    connectorTarball: string
    root: string
    /** The connector's own version. */
    version: string
    /** The release's kit version. */
    kitVersion: string
    databaseIds: string[]
    log: (line: string) => void
    consumer: InstallableConsumer
  },
): void {
  const { root, version, kitVersion, log } = o
  const mkdir = (name: string) => {
    const d = join(root, name)
    mkdirSync(d)
    return d
  }
  const extract = mkdir(`extract-${c.key}`)
  sh('tar', ['-xzf', o.tarball, '-C', extract], root)
  const pkgDir = join(extract, 'package')
  assertNoForbidden(pkgDir, { databaseIds: o.databaseIds })
  assertInstallableConnectorLayout(c, pkgDir, version, kitVersion)
  log(
    `${c.key} tarball ok: ${c.name} ${version}, ${readdirSync(pkgDir).length} top-level entries, imports only its own files and the kit`,
  )

  const dir = mkdir(`install-${c.key}`)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `vibase-check-${c.key}`, private: true }))
  sh(
    'npm',
    ['install', '--prefer-offline', '--no-audit', '--no-fund', '--no-progress', o.tarball, o.connectorTarball],
    dir,
  )
  const problems = installableInstalledProblems(c, join(dir, 'node_modules'))
  if (problems.length > 0) throw new ReleaseRefusal(`the ${c.key} install is not as expected: ${problems.join('; ')}`)
  log(`${c.key} installed with the kit (node_modules: @vibase/connector and ${c.name} only)`)

  writeFileSync(join(dir, 'consumer.mjs'), o.consumer.script)
  let ran: Record<string, unknown>
  try {
    ran = JSON.parse(sh('node', ['consumer.mjs'], dir).trim().split('\n').at(-1)!)
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? '')
    const cause =
      stderr.split('\n').find((l) => /Error/.test(l)) ?? (e instanceof Error ? e.message.split('\n')[0] : String(e))
    throw new ReleaseRefusal(`the installed ${c.name} did not load and run from a consumer: ${cause}`)
  }
  const wrong = o.consumer.judge(ran)
  if (wrong !== null) throw new ReleaseRefusal(`the installed ${c.name} did not behave as its decision says: ${wrong}`)
  log(o.consumer.passed)
}
