// The pure parts of `prepare-release.mjs` and `publish-release.mjs` ([[OPS693]] D8, [[DX991]] D13, [[CHN1117]] D8): the release version the five fixed-group packages share, and the publish lines read from `SHA256SUMS` (the SDK first, then the automation helper that depends on it, then the connector kit, then the connectors the release carries, which peer on the kit, then the CLI, then the server, which depends on the CLI).
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PACKAGES = [
  ['@vibase/cli', 'packages/cli'],
  ['@vibase/server-d1', 'packages/server-d1'],
  ['@vibase/sdk', 'packages/sdk'],
  ['@vibase/automation', 'packages/automation'],
  ['@vibase/connector', 'packages/connector'],
]

/** The version of `@vibase/cli`, `@vibase/server-d1`, `@vibase/sdk`, `@vibase/automation` and `@vibase/connector` under `root` (the changesets fixed group: the product version); throws an Error naming all of them and their versions when they differ. An installable connector has its own version and is not read here ([[CHN1117]] D2). */
export function releaseVersion(root = '.') {
  const found = PACKAGES.map(([name, dir]) => ({
    name,
    version: JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')).version,
  }))
  if (new Set(found.map((f) => f.version)).size > 1)
    throw new Error(`${found.map((f) => `${name(f)} ${f.version}`).join(', ')} differ`)
  return found[0].version
}
const name = (f) => f.name

/** The npm packages a release can carry, in the order a person publishes them: the SDK has no dependency on the others, the automation helper depends on the SDK, the connector kit depends on nothing, a connector peers on the kit, then the CLI, then the server, which depends on the CLI ([[AGT1045]] D8). The file name is `vibase-<short>-<version>.tgz`. */
export const PUBLISH_ORDER = [
  'sdk',
  'automation',
  'connector',
  'connector-sandbox',
  'connector-tally',
  'connector-zernio-dms',
  'connector-outlook',
  'cli',
  'server-d1',
]
const TARBALL =
  /^vibase-(connector-sandbox|connector-tally|connector-zernio-dms|connector-outlook|server-d1|automation|connector|sdk|cli)-(\d[0-9A-Za-z.+-]*)\.tgz$/

/** What `SHA256SUMS` (its text) lists to publish to npm, in publish order: `{ short, name, version, file, line }` per package (the template tarball and anything else is not a package). A connector the release does not carry is not listed, so it is not published. */
export function publishPlan(sumsText) {
  const found = []
  for (const l of sumsText.split('\n')) {
    const m = /^[0-9a-f]{64} {2}(\S+)$/.exec(l)
    const t = m && TARBALL.exec(m[1])
    if (t)
      found.push({
        short: t[1],
        name: `@vibase/${t[1]}`,
        version: t[2],
        file: m[1],
        line: `npm publish ${m[1]} --access public`,
      })
  }
  return PUBLISH_ORDER.flatMap((short) => found.filter((f) => f.short === short))
}

/** The five product packages (the fixed group) every release publishes; a connector is the only optional line. */
export const PRODUCT_PACKAGES = ['sdk', 'automation', 'connector', 'cli', 'server-d1']

/** Throws an Error unless the plan lists each of the five product packages at `version`, naming what is missing or at another version ([[CHN1117]] D8). */
export function assertProductListed(plan, version) {
  const problems = []
  for (const short of PRODUCT_PACKAGES) {
    const p = plan.find((x) => x.short === short)
    if (!p) problems.push(`@vibase/${short} is not listed`)
    else if (p.version !== version) problems.push(`@vibase/${short} is listed at ${p.version}, not ${version}`)
  }
  if (problems.length > 0)
    throw new Error(`SHA256SUMS does not list the release's product packages: ${problems.join('; ')}`)
}

/** The `npm publish` lines of a plan, in order. */
export const publishLines = (plan) => plan.map((p) => p.line)

/** The connectors a plan carries, named with their versions, or that it carries none. */
export function carriedSummary(plan) {
  const connectors = plan.filter((p) => p.short.startsWith('connector-'))
  return connectors.length === 0
    ? 'no connector carried: this release publishes only the product packages'
    : `connectors carried: ${connectors.map((p) => `${p.name}@${p.version}`).join(', ')}`
}

/** The last instruction `prepare-release` prints, after the npm publish lines: the template repository is updated only once the version is on npm ([[OPS784]], #935). */
export function templateLines(version) {
  return [
    `Last, only after all the npm publishes above have succeeded, update the Deploy to Cloudflare template (vibase-ai/deploy-vibase-to-cloudflare):`,
    `  pnpm publish-template ${version}   (add --dry-run to see the diff first)`,
    `Do it after the publish, never before: the template pins @vibase/server-d1@${version}, and until npm has it every button install fails.`,
  ]
}

/** Where `prepare-release` downloads a release's assets, and where `publish-template` reads the template tarball from. */
export function releaseDir(
  version,
  root = process.env.VIBASE_RELEASES_DIR ?? join(homedir(), 'code', 'vibase-releases'),
) {
  return join(root, `vibase-v${version}`)
}

/** The template tarball's file name in a release ([[OPS784]] P5). */
export const templateTarball = (version) => `vibase-template-${version}.tgz`

/** Throws an Error unless `file` is listed in the `SHA256SUMS` beside it and its bytes match. */
export function verifyListed(dir, file) {
  const sums = join(dir, 'SHA256SUMS')
  if (!existsSync(sums)) throw new Error(`${sums} is missing`)
  const line = readFileSync(sums, 'utf8')
    .split('\n')
    .map((l) => /^([0-9a-f]{64}) {2}(\S+)$/.exec(l))
    .find((m) => m?.[2] === file)
  if (!line) throw new Error(`${file} is not listed in ${sums}`)
  if (!existsSync(join(dir, file)))
    throw new Error(`${join(dir, file)} is missing: run \`pnpm prepare-release\` or download the release`)
  if (
    createHash('sha256')
      .update(readFileSync(join(dir, file)))
      .digest('hex') !== line[1]
  )
    throw new Error(`${file} does not match SHA256SUMS`)
}

/** Throws an Error unless the template's package.json pins `@vibase/server-d1` at exactly `version`. */
export function checkTemplatePin(templateDir, version) {
  const file = join(templateDir, 'package.json')
  if (!existsSync(file)) throw new Error(`${file} is missing: run \`pnpm release:build\` first`)
  const pin = JSON.parse(readFileSync(file, 'utf8')).dependencies?.['@vibase/server-d1']
  if (pin !== version)
    throw new Error(
      `the template pins @vibase/server-d1 at ${pin ?? 'nothing'}, not ${version}: run \`pnpm release:build\` at the release tag to restage it`,
    )
}

/** Makes `repoDir` hold exactly the files of `templateDir`: everything but `.git` is removed, then every file of the template is copied in (no fixed list). */
export function replaceContents(repoDir, templateDir) {
  for (const entry of readdirSync(repoDir))
    if (entry !== '.git') rmSync(join(repoDir, entry), { recursive: true, force: true })
  for (const entry of readdirSync(templateDir))
    cpSync(join(templateDir, entry), join(repoDir, entry), { recursive: true })
}
