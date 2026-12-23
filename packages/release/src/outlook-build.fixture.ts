// Test helper: builds `@vibase/connector-outlook` into a temp directory and stages the package, once per suite.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConnector } from './connector-build.js'
import { buildOutlook } from './outlook-build.js'
import { listFiles } from './manifest.js'
import { stageOutlook } from './stage.js'
import { readConnectorVersions, readReleaseVersion } from './version.js'

const REPO = fileURLToPath(new URL('../../..', import.meta.url))

export async function outlookBuildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'chn1133-build-'))
  await buildConnector({ outDir: join(root, 'kit') })
  await buildOutlook({ outDir: root, kitDistDir: join(root, 'kit', 'dist') })
  // CHN1117: the connector's own version, and the release's kit version for the peer floor.
  const version = readConnectorVersions(REPO)['outlook']
  const kitVersion = readReleaseVersion(REPO)
  const staged = join(root, 'staged')
  stageOutlook({
    outDir: staged,
    version,
    kitVersion,
    license: readFileSync(join(REPO, 'LICENSE'), 'utf8'),
    outlookReadme: readFileSync(join(REPO, 'packages', 'connector-outlook', 'README.md'), 'utf8'),
    outlookDistDir: join(root, 'dist'),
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
