// Test helper: builds `@vibase/connector-tally` into a temp directory and stages the package, once per suite.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConnector } from './connector-build.js'
import { buildTally } from './tally-build.js'
import { listFiles } from './manifest.js'
import { stageTally } from './stage.js'
import { readConnectorVersions, readReleaseVersion } from './version.js'

const REPO = fileURLToPath(new URL('../../..', import.meta.url))

export async function tallyBuildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'api1099-build-'))
  await buildConnector({ outDir: join(root, 'kit') })
  await buildTally({ outDir: root, kitDistDir: join(root, 'kit', 'dist') })
  // CHN1117: the connector's own version, and the release's kit version for the peer floor.
  const version = readConnectorVersions(REPO).tally
  const kitVersion = readReleaseVersion(REPO)
  const staged = join(root, 'staged')
  stageTally({
    outDir: staged,
    version,
    kitVersion,
    license: readFileSync(join(REPO, 'LICENSE'), 'utf8'),
    tallyReadme: readFileSync(join(REPO, 'packages', 'connector-tally', 'README.md'), 'utf8'),
    tallyDistDir: join(root, 'dist'),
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
