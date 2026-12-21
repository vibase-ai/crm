// Test helper: builds `@vibase/connector-sandbox` into a temp directory and stages the package, once per suite.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConnector } from './connector-build.js'
import { buildSandbox } from './sandbox-build.js'
import { listFiles } from './manifest.js'
import { stageSandbox } from './stage.js'
import { readConnectorVersions, readReleaseVersion } from './version.js'

const REPO = fileURLToPath(new URL('../../..', import.meta.url))

export async function sandboxBuildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'chn1071-build-'))
  await buildConnector({ outDir: join(root, 'kit') })
  await buildSandbox({ outDir: root, kitDistDir: join(root, 'kit', 'dist') })
  // CHN1117: the connector's own version, and the release's kit version for the peer floor.
  const version = readConnectorVersions(REPO).sandbox
  const kitVersion = readReleaseVersion(REPO)
  const staged = join(root, 'staged')
  stageSandbox({
    outDir: staged,
    version,
    kitVersion,
    license: readFileSync(join(REPO, 'LICENSE'), 'utf8'),
    sandboxReadme: readFileSync(join(REPO, 'packages', 'connector-sandbox', 'README.md'), 'utf8'),
    sandboxDistDir: join(root, 'dist'),
  })
  return {
    root,
    staged,
    version,
    kitVersion,
    files: listFiles(root)
      .filter((f) => f.startsWith('dist/'))
      .sort(),
  }
}
