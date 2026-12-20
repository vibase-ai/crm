// The build of `@vibase/connector-tally` ([[API1099]] D34): the generic build of an installable connector package over Tally.
import { buildInstallableConnector } from './connector-packages-build.js'
import { TALLY } from './connector-packages.js'

export const buildTally = (o: { outDir: string; kitDistDir: string }): Promise<void> =>
  buildInstallableConnector(TALLY, o)
