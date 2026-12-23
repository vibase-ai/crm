// The build of `@vibase/connector-outlook` ([[CHN1133]]): the generic build of an installable connector package over the Outlook connector.
import { buildInstallableConnector } from './connector-packages-build.js'
import { OUTLOOK } from './connector-packages.js'

export const buildOutlook = (o: { outDir: string; kitDistDir: string }): Promise<void> =>
  buildInstallableConnector(OUTLOOK, o)
