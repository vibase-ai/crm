// The build of `@vibase/connector-sandbox` ([[CHN1071]] D4, D6): the generic build of an installable connector package over the sandbox ([[API1099]] 1099.2).
import { buildInstallableConnector } from './connector-packages-build.js'
import { SANDBOX } from './connector-packages.js'

export const buildSandbox = (o: { outDir: string; kitDistDir: string }): Promise<void> =>
  buildInstallableConnector(SANDBOX, o)
