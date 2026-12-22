// The build of `@vibase/connector-zernio-dms` ([[CHN213]]): the generic build of an installable connector package over the Zernio DM connector.
import { buildInstallableConnector } from './connector-packages-build.js'
import { ZERNIO_DMS } from './connector-packages.js'

export const buildZernioDms = (o: { outDir: string; kitDistDir: string }): Promise<void> =>
  buildInstallableConnector(ZERNIO_DMS, o)
