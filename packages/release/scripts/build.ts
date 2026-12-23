// `pnpm release:build [--allow-dirty]` ([[OPS210]] D2-D6, [[OPS240]], [[CHN1117]] D8, D9): builds `packages/release/dist/vibase-cli-<version>.tgz` (`@vibase/cli`), `vibase-server-d1-<version>.tgz`
// (`@vibase/server-d1`), `vibase-sdk-<version>.tgz` (`@vibase/sdk`, [[OPS693]]), `vibase-automation-<version>.tgz` (`@vibase/automation`, [[DX991]] D13), the template tarball and one `SHA256SUMS`. Nothing is published, nothing leaves the machine.
// The Worker is built by `wrangler deploy --dry-run --outdir` against a config derived from `packages/server-d1/wrangler.jsonc`'s top level (no `env`
// blocks, so no instance id) and run with a minimal environment: no Cloudflare credential, no `.env` is read.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'jsonc-parser'
import { CONTROL_MIGRATIONS, MIGRATIONS } from '@vibase/storage-d1'
import { buildCli } from '../../cli/scripts/build.js'
import { buildApp } from '../../server-d1/scripts/build-app.js'
import { buildUi } from '../../server-d1/scripts/build-ui.js'
import { buildInstance } from '../../server-d1/scripts/instance/build.js'
import { envDatabaseIds, assertNoForbidden } from '../src/forbidden.js'
import { releaseCommit } from '../src/git.js'
import {
  assertAutomationLayout,
  assertConnectorLayout,
  assertSandboxLayout,
  assertTallyLayout,
  assertOutlookLayout,
  assertZernioDmsLayout,
  assertClientLayout,
  assertCommit,
  assertSdkLayout,
  assertServerLayout,
} from '../src/layout.js'
import { listFiles } from '../src/manifest.js'
import { readConnectorVersions, readReleaseVersion } from '../src/version.js'
import { assertSameVersionSameCode, carriedOf, gitView, planCarry, type CarryPlan } from '../src/carry.js'
import { packRelease } from '../src/pack.js'
import { buildAutomation } from '../src/automation-build.js'
import { buildConnector } from '../src/connector-build.js'
import { buildSandbox } from '../src/sandbox-build.js'
import { buildTally } from '../src/tally-build.js'
import { buildOutlook } from '../src/outlook-build.js'
import { buildZernioDms } from '../src/zernio-dms-build.js'
import { buildSdk } from '../src/sdk-build.js'
import { stageTemplate } from '../src/template.js'
import {
  deriveBaseConfig,
  readRuntimeDependencies,
  readWranglerVersion,
  stageClient,
  stageAutomation,
  stageConnector,
  stageSandbox,
  stageTally,
  stageOutlook,
  stageZernioDms,
  stageSdk,
  listSkillNames,
  stageServer,
} from '../src/stage.js'

const PKG = fileURLToPath(new URL('..', import.meta.url))
const REPO = join(PKG, '..', '..')
const SERVER_D1 = join(REPO, 'packages', 'server-d1')
export const DIST = join(PKG, 'dist')

/** A minimal environment for wrangler's offline dry run: no Cloudflare credential, no repo variable. */
export const wranglerEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  CI: '1',
  WRANGLER_SEND_METRICS: 'false',
})

export async function buildRelease(opts: { allowDirty?: boolean } = {}): Promise<{
  client: string
  server: string
  sdk: string
  automation: string
  connector: string
  sandbox: string
  tally: string
  zernioDms: string
  outlook: string
  template?: string
  sums: string
  version: string
  commit: string
  carry: CarryPlan
}> {
  const version = readReleaseVersion(REPO)
  const connectorVersions = readConnectorVersions(REPO)
  // [[CHN1117]] D8, D9: which connectors this release carries, and the refusal of a connector whose version did not move though a file it publishes did.
  const git = gitView(REPO)
  const carry = planCarry(git, version, connectorVersions)
  assertSameVersionSameCode(git, carry)
  const commit = releaseCommit({ cwd: REPO, allowDirty: opts.allowDirty })
  const wranglerVersion = readWranglerVersion(join(SERVER_D1, 'package.json'))
  const runtimeDependencies = readRuntimeDependencies(join(SERVER_D1, 'package.json'))
  const sourceConfig = readFileSync(join(SERVER_D1, 'wrangler.jsonc'), 'utf8')
  const work = mkdtempSync(join(tmpdir(), 'vibase-release-'))
  try {
    const cliJs = join(work, 'cli', 'vibase.js')
    await buildCli({ outfile: cliJs, version })
    const serverJs = join(work, 'cli', 'server.js')
    await buildInstance({ outfile: serverJs })
    const assets = join(work, 'assets')
    await buildUi(assets)
    await buildApp(assets)
    const migrationsDir = join(REPO, 'packages', 'storage-d1', 'migrations')
    const controlMigrationsDir = join(REPO, 'packages', 'storage-d1', 'control-migrations')
    const buildConfig = join(work, 'wrangler.build.jsonc')
    writeFileSync(
      buildConfig,
      JSON.stringify(
        deriveBaseConfig(sourceConfig, {
          main: join(SERVER_D1, 'src', 'core.ts'),
          assetsDirectory: assets,
          migrationsDir,
          controlMigrationsDir,
        }),
      ),
    )
    const wrangler = join(SERVER_D1, 'node_modules', '.bin', 'wrangler')
    execFileSync(wrangler, ['deploy', '--dry-run', '--outdir', join(work, 'wout'), '-c', buildConfig], {
      cwd: work,
      env: wranglerEnv(),
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    const common = {
      version,
      commit,
      builtAt: new Date().toISOString(),
      wranglerVersion,
      runtimeDependencies,
      compatibilityDate: (parse(sourceConfig) as { compatibility_date: string }).compatibility_date,
      node: '>=22',
      cliJs,
      serverJs,
      workerEntry: join(work, 'wout', 'core.js'),
      schemaFileJson: join(SERVER_D1, 'vibase.schema.schema.json'),
      assetsUiDir: join(assets, 'assets', 'ui'),
      assetsAppDir: join(assets, 'assets', 'app'),
      skillsDir: join(REPO, 'skills'),
      migrationsDir,
      controlMigrationsDir,
      baseConfigText: sourceConfig,
      license: readFileSync(join(REPO, 'LICENSE'), 'utf8'),
      clientReadme: readFileSync(join(REPO, 'README.md'), 'utf8'),
      serverReadme: readFileSync(join(PKG, 'templates', 'server-d1-README.md'), 'utf8'),
      migrations: MIGRATIONS,
      controlMigrations: CONTROL_MIGRATIONS,
    }
    const sdkBuild = join(work, 'sdk-build')
    await buildSdk({ outDir: sdkBuild })
    const automationBuild = join(work, 'automation-build')
    await buildAutomation({ outDir: automationBuild, sdkDistDir: join(sdkBuild, 'dist') })
    const connectorBuild = join(work, 'connector-build')
    await buildConnector({ outDir: connectorBuild })
    const sandboxBuild = join(work, 'sandbox-build')
    await buildSandbox({ outDir: sandboxBuild, kitDistDir: join(connectorBuild, 'dist') })
    const tallyBuild = join(work, 'tally-build')
    await buildTally({ outDir: tallyBuild, kitDistDir: join(connectorBuild, 'dist') })
    const zernioDmsBuild = join(work, 'zernio-dms-build')
    await buildZernioDms({ outDir: zernioDmsBuild, kitDistDir: join(connectorBuild, 'dist') })
    const outlookBuild = join(work, 'outlook-build')
    await buildOutlook({ outDir: outlookBuild, kitDistDir: join(connectorBuild, 'dist') })
    const clientDir = join(work, 'package-cli')
    const serverDir = join(work, 'package-server-d1')
    mkdirSync(clientDir)
    mkdirSync(serverDir)
    const sdkDir = join(work, 'package-sdk')
    mkdirSync(sdkDir)
    const automationDir = join(work, 'package-automation')
    mkdirSync(automationDir)
    const connectorDir = join(work, 'package-connector')
    mkdirSync(connectorDir)
    const sandboxDir = join(work, 'package-sandbox')
    mkdirSync(sandboxDir)
    const tallyDir = join(work, 'package-tally')
    mkdirSync(tallyDir)
    const zernioDmsDir = join(work, 'package-zernio-dms')
    mkdirSync(zernioDmsDir)
    const outlookDir = join(work, 'package-outlook')
    mkdirSync(outlookDir)
    stageClient({ ...common, outDir: clientDir })
    const manifest = stageServer({ ...common, outDir: serverDir })
    stageSdk({
      outDir: sdkDir,
      version,
      license: common.license,
      sdkReadme: readFileSync(join(REPO, 'packages', 'sdk', 'README.md'), 'utf8'),
      sdkDistDir: join(sdkBuild, 'dist'),
    })
    stageAutomation({
      outDir: automationDir,
      version,
      license: common.license,
      automationReadme: readFileSync(join(REPO, 'packages', 'automation', 'README.md'), 'utf8'),
      automationDistDir: join(automationBuild, 'dist'),
    })
    stageConnector({
      outDir: connectorDir,
      version,
      license: common.license,
      connectorReadme: readFileSync(join(REPO, 'packages', 'connector', 'README.md'), 'utf8'),
      connectorDistDir: join(connectorBuild, 'dist'),
    })
    stageSandbox({
      outDir: sandboxDir,
      version: connectorVersions.sandbox,
      kitVersion: version,
      license: common.license,
      sandboxReadme: readFileSync(join(REPO, 'packages', 'connector-sandbox', 'README.md'), 'utf8'),
      sandboxDistDir: join(sandboxBuild, 'dist'),
    })
    stageTally({
      outDir: tallyDir,
      version: connectorVersions.tally,
      kitVersion: version,
      license: common.license,
      tallyReadme: readFileSync(join(REPO, 'packages', 'connector-tally', 'README.md'), 'utf8'),
      tallyDistDir: join(tallyBuild, 'dist'),
    })
    stageZernioDms({
      outDir: zernioDmsDir,
      version: connectorVersions['zernio-dms'],
      kitVersion: version,
      license: common.license,
      zernioDmsReadme: readFileSync(join(REPO, 'packages', 'connector-zernio-dms', 'README.md'), 'utf8'),
      zernioDmsDistDir: join(zernioDmsBuild, 'dist'),
    })
    stageOutlook({
      outDir: outlookDir,
      version: connectorVersions.outlook,
      kitVersion: version,
      license: common.license,
      outlookReadme: readFileSync(join(REPO, 'packages', 'connector-outlook', 'README.md'), 'utf8'),
      outlookDistDir: join(outlookBuild, 'dist'),
    })
    const databaseIds = envDatabaseIds(sourceConfig)
    for (const dir of [
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      tallyDir,
      zernioDmsDir,
      outlookDir,
    ])
      assertNoForbidden(dir, { databaseIds })
    assertClientLayout(clientDir, version)
    assertServerLayout(serverDir, version, listSkillNames(common.skillsDir))
    assertSdkLayout(sdkDir, version)
    assertAutomationLayout(automationDir, version)
    assertConnectorLayout(connectorDir, version)
    assertSandboxLayout(sandboxDir, connectorVersions.sandbox, version)
    assertTallyLayout(tallyDir, connectorVersions.tally, version)
    assertZernioDmsLayout(zernioDmsDir, connectorVersions['zernio-dms'], version)
    assertOutlookLayout(outlookDir, connectorVersions.outlook, version)
    console.log(`sdk: ${listFiles(sdkDir).length} files staged, scanned for forbidden content, layout asserted`)
    console.log(
      `automation: ${listFiles(automationDir).length} files staged, scanned for forbidden content, layout asserted`,
    )
    console.log(
      `connector: ${listFiles(connectorDir).length} files staged, scanned for forbidden content, layout asserted`,
    )
    console.log(`sandbox: ${listFiles(sandboxDir).length} files staged, scanned for forbidden content, layout asserted`)
    console.log(`tally: ${listFiles(tallyDir).length} files staged, scanned for forbidden content, layout asserted`)
    console.log(
      `zernio-dms: ${listFiles(zernioDmsDir).length} files staged, scanned for forbidden content, layout asserted`,
    )
    console.log(`outlook: ${listFiles(outlookDir).length} files staged, scanned for forbidden content, layout asserted`)
    assertCommit(manifest.commit)
    // [[OPS784]] D10, P2: the Deploy button's template, staged beside the tarballs with the exact pin, then packed into a release asset (P5).
    stageTemplate({ srcDir: join(PKG, 'template'), outDir: join(DIST, 'template'), version, databaseIds })
    console.log(`template: staged to ${join(DIST, 'template')} with ${'@vibase/server-d1'} pinned at ${version}`)
    return {
      ...packRelease({
        clientDir,
        serverDir,
        sdkDir,
        automationDir,
        connectorDir,
        sandboxDir,
        tallyDir,
        zernioDmsDir,
        outlookDir,
        dist: DIST,
        version,
        connectorVersions,
        carry: Object.fromEntries(carry.connectors.map((k) => [k.connector.key, k.carried])) as Record<
          'sandbox' | 'tally' | 'zernio-dms' | 'outlook',
          boolean
        >,
        templateDir: join(DIST, 'template'),
      }),
      version,
      commit,
      carry,
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const {
    client,
    server,
    sdk,
    automation,
    connector,
    sandbox,
    tally,
    zernioDms,
    outlook,
    template,
    sums,
    version,
    commit,
    carry,
  } = await buildRelease({
    allowDirty: process.argv.includes('--allow-dirty'),
  })
  console.log(
    `built ${client}\nbuilt ${server}\nbuilt ${sdk}\nbuilt ${automation}\nbuilt ${connector}\nbuilt ${sandbox}\nbuilt ${tally}\nbuilt ${zernioDms}\nbuilt ${outlook}\nbuilt ${template}\nwrote ${sums}\nversion ${version}, commit ${commit}`,
  )
  const carried = carriedOf(carry)
  console.log(
    carried.length === 0
      ? `no connector carried (since ${carry.previousTag ?? 'no previous tag'}): the release's connectors are checked, not attached`
      : `connectors carried (previous release tag ${carry.previousTag ?? 'none'}): ${carried.map((k) => `${k.connector.name}@${k.version}`).join(', ')}`,
  )
}
