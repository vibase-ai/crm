// CHN1131 group 4 ([[CHN211]] D12, D13): `@vibase/connector-outlook` through the instance's real reader, as an operator installs it (`connectors/outlook.ts` re-exporting the package): it loads, passes the static checks, and is read as
// the OAuth connector of provider `microsoft`. The package's own tests prove its behaviour; this proves the deploy accepts the declaration.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { realDeps } from '../main.js'
import { readConnectors } from './reader.js'

const SERVER = fileURLToPath(new URL('../../..', import.meta.url))
const KIT = fileURLToPath(new URL('../../../../connector', import.meta.url))
const OUTLOOK = fileURLToPath(new URL('../../../../connector-outlook/src/index.ts', import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('CHN1131 group 4: the instance reader accepts @vibase/connector-outlook', () => {
  it('reads it as connector outlook of provider microsoft, channel email, capture and send, the sync and maintain Workflows and the 15-minute tick', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1131-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
    mkdirSync(join(dir, 'node_modules', '@vibase'), { recursive: true })
    symlinkSync(KIT, join(dir, 'node_modules', '@vibase', 'connector'), 'dir')
    const pkg = join(dir, 'node_modules', '@vibase', 'connector-outlook')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({ name: '@vibase/connector-outlook', type: 'module', main: 'index.ts' }),
    )
    writeFileSync(join(pkg, 'index.ts'), `export { default } from ${JSON.stringify(OUTLOOK)}\n`)
    mkdirSync(join(dir, 'connectors'))
    writeFileSync(join(dir, 'connectors', 'outlook.ts'), "export { default } from '@vibase/connector-outlook'\n")
    const deps = {
      ...realDeps(
        { stdout: () => {}, stderr: () => {}, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
        SERVER,
      ),
      cwd: dir,
    }
    const read = readConnectors(deps, dir)
    expect(read.problems).toEqual([])
    expect(read.connectors).toHaveLength(1)
    expect(read.connectors[0]).toMatchObject({
      id: 'outlook',
      file: 'connectors/outlook.ts',
      provider: 'microsoft',
      channels: ['email'],
      capabilities: ['capture', 'send'],
      receives: { where: { kind: ['mail'] } },
      workflows: [{ key: 'sync' }, { key: 'maintain' }],
      tick: { every_minutes: 15 },
    })
  })
})
