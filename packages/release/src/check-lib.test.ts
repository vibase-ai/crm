// [[OPS709]] D7, [[CHN1117]] D8: `release:check`'s arguments (zero or nine tarballs; a connector the release does not carry is in dist/uncarried, at its own version) and the SHA256SUMS step.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CHECK_USAGE, CheckUsageError, resolveCheckArgs, verifyBesideSums } from './check-lib.js'
import { ReleaseRefusal } from './errors.js'
import { UNCARRIED_DIR } from './pack.js'

const PKG = fileURLToPath(new URL('..', import.meta.url))
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

const OWN = { sandbox: '0.3.0', tally: '0.4.2', 'zernio-dms': '0.5.1', outlook: '0.6.3' }

describe('D7 arguments: zero or nine tarballs', () => {
  it('zero arguments default the five product tarballs to dist/vibase-<name>-<version>.tgz and a connector to its own version, beside them when carried', () => {
    const d = mkdtempSync(join(tmpdir(), 'chn1117-args-'))
    dirs.push(d)
    writeFileSync(join(d, 'vibase-connector-sandbox-0.3.0.tgz'), 's')
    writeFileSync(join(d, 'vibase-connector-tally-0.4.2.tgz'), 't')
    writeFileSync(join(d, 'vibase-connector-zernio-dms-0.5.1.tgz'), 'z')
    writeFileSync(join(d, 'vibase-connector-outlook-0.6.3.tgz'), 'o')
    expect(resolveCheckArgs([], d, '1.2.3', OWN)).toEqual({
      client: join(d, 'vibase-cli-1.2.3.tgz'),
      server: join(d, 'vibase-server-d1-1.2.3.tgz'),
      sdk: join(d, 'vibase-sdk-1.2.3.tgz'),
      automation: join(d, 'vibase-automation-1.2.3.tgz'),
      connector: join(d, 'vibase-connector-1.2.3.tgz'),
      sandbox: join(d, 'vibase-connector-sandbox-0.3.0.tgz'),
      tally: join(d, 'vibase-connector-tally-0.4.2.tgz'),
      zernioDms: join(d, 'vibase-connector-zernio-dms-0.5.1.tgz'),
      outlook: join(d, 'vibase-connector-outlook-0.6.3.tgz'),
    })
  })
  it('a connector the release does not carry is found in dist/uncarried, a carried one beside the others', () => {
    const d = mkdtempSync(join(tmpdir(), 'chn1117-args-'))
    dirs.push(d)
    mkdirSync(join(d, UNCARRIED_DIR))
    writeFileSync(join(d, UNCARRIED_DIR, 'vibase-connector-sandbox-0.3.0.tgz'), 's')
    writeFileSync(join(d, 'vibase-connector-tally-0.4.2.tgz'), 't')
    const got = resolveCheckArgs([], d, '1.2.3', OWN)
    expect(got.sandbox).toBe(join(d, UNCARRIED_DIR, 'vibase-connector-sandbox-0.3.0.tgz'))
    expect(got.tally).toBe(join(d, 'vibase-connector-tally-0.4.2.tgz'))
  })
  it('nine arguments are cli, server, sdk, automation, connector, sandbox, tally, zernio-dms, outlook in that order', () => {
    expect(
      resolveCheckArgs(
        ['a.tgz', 'b.tgz', 'c.tgz', 'd.tgz', 'e.tgz', 'f.tgz', 'g.tgz', 'h.tgz', 'i.tgz'],
        '/d',
        '1.2.3',
        OWN,
      ),
    ).toEqual({
      client: 'a.tgz',
      server: 'b.tgz',
      sdk: 'c.tgz',
      automation: 'd.tgz',
      connector: 'e.tgz',
      sandbox: 'f.tgz',
      tally: 'g.tgz',
      zernioDms: 'h.tgz',
      outlook: 'i.tgz',
    })
  })
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 10])('%i arguments are refused with the usage line', (n) => {
    const args = Array.from({ length: n }, (_, i) => `t${i}.tgz`)
    expect(() => resolveCheckArgs(args, '/d', '1.2.3', OWN)).toThrow(CheckUsageError)
    expect(() => resolveCheckArgs(args, '/d', '1.2.3', OWN)).toThrow(CHECK_USAGE)
  })
  it('the script refuses two arguments with the usage line and exit 2, before any work', () => {
    const r = spawnSync('pnpm', ['exec', 'tsx', 'scripts/check.ts', 'one.tgz', 'two.tgz'], {
      cwd: PKG,
      encoding: 'utf8',
    })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain(CHECK_USAGE)
    expect(r.stdout).not.toContain('ok')
  })
})

describe('D7 sums: SHA256SUMS beside the tarballs is verified', () => {
  function dist(sdkLineHash?: string) {
    const d = mkdtempSync(join(tmpdir(), 'ops709-sums-'))
    dirs.push(d)
    const files = {
      'vibase-cli-1.0.0.tgz': 'cli',
      'vibase-server-d1-1.0.0.tgz': 'server',
      'vibase-sdk-1.0.0.tgz': 'sdk',
      'vibase-automation-1.0.0.tgz': 'automation',
      'vibase-connector-1.0.0.tgz': 'connector',
      'vibase-connector-sandbox-1.0.0.tgz': 'sandbox',
      'vibase-connector-tally-1.0.0.tgz': 'tally',
      'vibase-connector-zernio-dms-1.0.0.tgz': 'zernio',
      'vibase-connector-outlook-1.0.0.tgz': 'outlook',
    }
    for (const [f, text] of Object.entries(files)) writeFileSync(join(d, f), text)
    writeFileSync(
      join(d, 'SHA256SUMS'),
      Object.entries(files)
        .map(([f, text]) => `${f === 'vibase-sdk-1.0.0.tgz' && sdkLineHash ? sdkLineHash : sha(text)}  ${f}`)
        .join('\n') + '\n',
    )
    return {
      client: join(d, 'vibase-cli-1.0.0.tgz'),
      server: join(d, 'vibase-server-d1-1.0.0.tgz'),
      sdk: join(d, 'vibase-sdk-1.0.0.tgz'),
      automation: join(d, 'vibase-automation-1.0.0.tgz'),
      connector: join(d, 'vibase-connector-1.0.0.tgz'),
      sandbox: join(d, 'vibase-connector-sandbox-1.0.0.tgz'),
      tally: join(d, 'vibase-connector-tally-1.0.0.tgz'),
      zernioDms: join(d, 'vibase-connector-zernio-dms-1.0.0.tgz'),
      outlook: join(d, 'vibase-connector-outlook-1.0.0.tgz'),
    }
  }
  it('right sums: the log line says SHA256SUMS is ok', () => {
    expect(verifyBesideSums(dist())).toMatch(/SHA256SUMS ok/)
  })
  it('a connector the release does not carry sits in dist/uncarried, is not listed, and does not stop the product tarballs being verified', () => {
    const t = dist()
    const d = join(t.client, '..')
    mkdirSync(join(d, UNCARRIED_DIR))
    writeFileSync(join(d, UNCARRIED_DIR, 'vibase-connector-sandbox-0.3.0.tgz'), 'x')
    expect(verifyBesideSums({ ...t, sandbox: join(d, UNCARRIED_DIR, 'vibase-connector-sandbox-0.3.0.tgz') })).toMatch(
      /SHA256SUMS ok/,
    )
  })
  it('an SDK line that does not match the SDK tarball is refused, naming that tarball', () => {
    const t = dist('0'.repeat(64))
    expect(() => verifyBesideSums(t)).toThrow(ReleaseRefusal)
    expect(() => verifyBesideSums(t)).toThrow(/vibase-sdk-1\.0\.0\.tgz \(mismatch\)/)
  })
  it('tarballs in different directories, or no SHA256SUMS: nothing is verified', () => {
    const t = dist()
    expect(verifyBesideSums({ ...t, sdk: '/elsewhere/vibase-sdk-1.0.0.tgz' })).toBeNull()
  })
})
