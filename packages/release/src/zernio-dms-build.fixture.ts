// Test helper: builds `@vibase/connector-zernio-dms` into a temp directory and stages the package, once per suite.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConnector } from './connector-build.js'
import { buildZernioDms } from './zernio-dms-build.js'
import { listFiles } from './manifest.js'
import { stageZernioDms } from './stage.js'
import { readConnectorVersions, readReleaseVersion } from './version.js'

const REPO = fileURLToPath(new URL('../../..', import.meta.url))

export async function zernioDmsBuildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'chn213-build-'))
  await buildConnector({ outDir: join(root, 'kit') })
  await buildZernioDms({ outDir: root, kitDistDir: join(root, 'kit', 'dist') })
  // CHN1117: the connector's own version, and the release's kit version for the peer floor.
  const version = readConnectorVersions(REPO)['zernio-dms']
  const kitVersion = readReleaseVersion(REPO)
  const staged = join(root, 'staged')
  stageZernioDms({
    outDir: staged,
    version,
    kitVersion,
    license: readFileSync(join(REPO, 'LICENSE'), 'utf8'),
    zernioDmsReadme: readFileSync(join(REPO, 'packages', 'connector-zernio-dms', 'README.md'), 'utf8'),
    zernioDmsDistDir: join(root, 'dist'),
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
