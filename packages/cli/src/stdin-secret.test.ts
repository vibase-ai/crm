import { composeD1Worker, openWorkerD1 } from '@vibase/server-d1/test'
import { describe, expect, it } from 'vitest'
import { CliError } from './errors.js'
import { deriveCommand, mergeDocuments } from './derive.js'
import { parseInvocation, type InvokeIo } from './invoke.js'

// [[API1095]] group 8 (1095.11): `inbound-endpoints set-secret` reads the secret from stdin only, as `login --api-key` reads its key: no argv flag, no `--data`, a terminal refused. The operation is the one the server documents.
const doc = {
  openapi: '3.1.0',
  paths: {
    '/meta/v1/inbound-endpoints/one/set-secret': {
      post: {
        operationId: 'inbound_endpoints.set_secret',
        summary: "Set an inbound endpoint's signing secret to a value you hold",
        parameters: [
          { name: 'id', in: 'query', required: false, schema: { type: 'string' } },
          { name: 'name', in: 'query', required: false, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { secret: { type: 'string', description: 'The signing secret.' } },
                required: ['secret'],
                additionalProperties: false,
              },
            },
          },
        },
        responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    },
  },
}
const [op] = mergeDocuments([{ source: 'meta', doc }])
const cmd = deriveCommand(op!)
const io = (stdin: string, isTTY = false): InvokeIo & { reads: number } => {
  const x = {
    reads: 0,
    readFile: async () => '',
    readStdin: async () => {
      x.reads++
      return stdin
    },
    stdinIsTTY: isTTY,
  }
  return x
}
const usageError = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (x) => x,
  )
  expect(e).toBeInstanceOf(CliError)
  expect((e as CliError).exit).toBe(2)
  return e as CliError
}

describe('8. set-secret reads the secret from stdin only (1095.11)', () => {
  it('the derived command is set-secret with --id and --name flags and no secret flag, and the secret is not a --data property either', () => {
    expect(cmd).toMatchObject({ resource: 'inbound-endpoints', action: 'set-secret', method: 'POST' })
    expect(cmd.flags.map((f) => f.name).sort()).toEqual(['id', 'name'])
    expect(cmd.dataOnly).toEqual([])
    expect(cmd.hasBody).toBe(true)
  })

  it('sends stdin as the secret (a trailing newline dropped) with the selector in the query', async () => {
    const i = io('whsec_abcdef0123456789abcdef0123456789\n')
    const inv = await parseInvocation(cmd, ['--name', 'github'], i)
    expect(inv.body).toEqual({ secret: 'whsec_abcdef0123456789abcdef0123456789' })
    expect(inv.query).toEqual([['name', 'github']])
    expect(inv.path).toBe('/meta/v1/inbound-endpoints/one/set-secret')
    expect(i.reads).toBe(1)
  })

  it('refuses a terminal stdin before reading it', async () => {
    const i = io('x'.repeat(20), true)
    const e = await usageError(parseInvocation(cmd, ['--name', 'github'], i))
    expect(e.message).toMatch(/stdin is a terminal/)
    expect(i.reads).toBe(0)
  })

  it('refuses a secret flag and a --data body, without echoing a value', async () => {
    const flag = await usageError(
      parseInvocation(cmd, ['--name', 'github', '--secret', 'hunter2hunter2hunter2'], io('x')),
    )
    expect(flag.message).not.toContain('hunter2')
    const data = await usageError(
      parseInvocation(cmd, ['--name', 'github', '--data', '{"secret":"hunter2hunter2hunter2"}'], io('x')),
    )
    expect(data.message).not.toContain('hunter2')
    expect(data.message).toMatch(/stdin/)
  })

  it('refuses an empty stdin', async () => {
    await usageError(parseInvocation(cmd, ['--id', '0190b2c4-0000-7000-8000-000000000001'], io('\n')))
    await usageError(parseInvocation(cmd, ['--id', '0190b2c4-0000-7000-8000-000000000001'], io('')))
  })

  it('every other command with a body keeps its flags and --data', async () => {
    const other = deriveCommand({ ...op!, id: 'inbound_endpoints.update', path: '/meta/v1/inbound-endpoints/one' })
    expect(other.flags.map((f) => f.name)).toContain('secret')
    const inv = await parseInvocation(other, ['--secret', 'abc'], io('', true))
    expect(inv.body).toEqual({ secret: 'abc' })
  })

  it("the meta document the composed D1 app serves derives set-secret with stdinSecret 'secret' and no secret flag", async () => {
    const w = await openWorkerD1()
    try {
      const worker = composeD1Worker({ DB: w.d1, AUTH_PROVIDER: '' })
      const res = await worker.fetch(new Request('https://vibase.test/meta/v1/openapi.json'))
      expect(res.status).toBe(200)
      const real = mergeDocuments([{ source: 'meta', doc: await res.json() }]).find(
        (o) => o.id === 'inbound_endpoints.set_secret',
      )
      expect(real).toBeDefined()
      const derived = deriveCommand(real!)
      expect(derived).toMatchObject({ resource: 'inbound-endpoints', action: 'set-secret', stdinSecret: 'secret' })
      expect(derived.flags.map((f) => f.name)).not.toContain('secret')
      expect(derived.dataOnly).not.toContain('secret')
    } finally {
      await w.dispose()
    }
  })
})
