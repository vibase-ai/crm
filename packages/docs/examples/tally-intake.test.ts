// [[API1094]] group 8 (D32, 1094.6): the Tally recipe, tested with a fake step and a fake Vibase as `lead-followup.test.ts` is. Its scopes are read from the operation registry.
import { createVibaseRegistry, WEBHOOK_DELIVERY_SCOPE_STRING } from '@vibase/api'
import { register } from '@vibase/automation'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { eventRecord, makeEnv } from '../../automation/test/helpers.js'
import { builtInOperations } from '../../sdk/src/generated/operations.js'
import automation, { TallyIntake } from './tally-intake.js'

register('tally-intake', automation)
afterEach(() => vi.unstubAllGlobals())

const IDS = {
  receipt: '0192f4a0-0000-7000-8000-000000000001',
  message: '0192f4a0-0000-7000-8000-000000000002',
  interaction: '0192f4a0-0000-7000-8000-000000000003',
  identity: '0192f4a0-0000-7000-8000-000000000004',
  contact: '0192f4a0-0000-7000-8000-000000000005',
}
const receipt = (over: Record<string, unknown> = {}) =>
  eventRecord({
    type: 'inbound_webhook.received',
    resource_type: 'inbound_webhook',
    resource_id: IDS.receipt,
    after: { id: IDS.receipt, endpoint: 'tally-demo', verified: true, ...over },
  })

interface Request {
  method: string
  path: string
  body: unknown
}

/** A Vibase that captures a Tally receipt (the connector derives form, submitter and answers) and holds the submitter's contact. */
function fakeVibase(o: { existing?: boolean; content?: string } = {}) {
  const requests: Request[] = []
  const json = (status: number, value: unknown) => Response.json(value, { status })
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = init?.method ?? 'GET'
    requests.push({
      method,
      path: url.pathname + url.search,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })
    if (url.pathname === `/api/v1/inbound-webhooks/${IDS.receipt}/capture`)
      return json(200, {
        form_id: 'f1',
        message_id: IDS.message,
        thread_id: 't1',
        interaction_id: IDS.interaction,
        existing: o.existing === true,
      })
    if (url.pathname === `/api/v1/messages/${IDS.message}/content`)
      return json(200, { content: o.content ?? '**Company:** Acme Inc\n\n**Company size:** 11-50\n' })
    if (url.pathname === `/api/v1/interactions/${IDS.interaction}`)
      return json(200, {
        id: IDS.interaction,
        participants: [{ identity_id: IDS.identity, role: 'from', name: 'Ada' }],
      })
    if (url.pathname === `/api/v1/identities/${IDS.identity}`)
      return json(200, { id: IDS.identity, kind: 'email', value: 'ada@acme.test', contact_id: IDS.contact })
    if (url.pathname === `/api/v1/contacts/${IDS.contact}` && method === 'PATCH') return json(200, { id: IDS.contact })
    return json(404, { error: { code: 'not_found', message: `no route ${method} ${url.pathname}` } })
  }
  return { requests, fetch }
}

const step = {
  do: async (_name: string, ...rest: unknown[]) => (rest.at(-1) as () => Promise<unknown>)(),
}
async function run(payload: unknown, o: { existing?: boolean; content?: string } = {}) {
  const vibase = fakeVibase(o)
  vi.stubGlobal('fetch', vibase.fetch)
  const { env } = makeEnv('tally-intake')
  const result = await new TallyIntake({} as never, { ...env, VIBASE_URL: 'http://vibase.test' } as never).run(
    { payload } as never,
    step as never,
  )
  return { result, requests: vibase.requests }
}
const capture = (requests: Request[]) => requests.filter((r) => r.path.endsWith('/capture'))
const patches = (requests: Request[]) => requests.filter((r) => r.method === 'PATCH')

describe('the Tally recipe (D32, 1094.6)', () => {
  it('declares one inbound endpoint made from the tally integration, and the scopes of what it reads and writes', () => {
    expect(automation.on).toEqual(['inbound_webhook.received'])
    expect(automation.inbound).toEqual([{ name: 'tally-demo', integration: 'tally' }])
  })

  it('captures with the receipt id only: no form, no submitter, no answers sent', async () => {
    const { requests } = await run(receipt())
    expect(capture(requests)).toHaveLength(1)
    expect(capture(requests)[0]!.body).toEqual({})
  })

  it('reads the answers and fills company_name__c and company_size__c on the submitter’s contact', async () => {
    const { requests, result } = await run(receipt())
    expect(patches(requests)).toHaveLength(1)
    expect(patches(requests)[0]!.path).toBe(`/api/v1/contacts/${IDS.contact}`)
    expect(patches(requests)[0]!.body).toEqual({ company_name__c: 'Acme Inc', company_size__c: '11-50' })
    expect(result).toMatchObject({ outcome: 'captured' })
  })

  it('does not capture an unverified receipt', async () => {
    const { requests, result } = await run(receipt({ verified: false }))
    expect(requests).toEqual([])
    expect(result).toEqual({ outcome: 'skipped', reason: 'unverified' })
  })

  it('a replayed event captures once: the second capture answers existing and nothing is written again', async () => {
    const { requests, result } = await run(receipt(), { existing: true })
    expect(capture(requests)).toHaveLength(1)
    expect(patches(requests)).toEqual([])
    expect(result).toMatchObject({ outcome: 'already_captured' })
  })

  it('undoes the Markdown escapes of the rendered content in the label and the value', async () => {
    const { requests } = await run(receipt(), { content: '**Company:** Acme\\@x\\.io\n\n**Company size:** 11\\-50\n' })
    expect(patches(requests)[0]!.body).toEqual({ company_name__c: 'Acme@x.io', company_size__c: '11-50' })
  })

  it('writes only the fields the answers hold', async () => {
    const { requests } = await run(receipt(), { content: '**Company:** Acme Inc\n' })
    expect(patches(requests)[0]!.body).toEqual({ company_name__c: 'Acme Inc' })
  })

  it('declares exactly the scope of every operation the run calls, read from the registry', async () => {
    const { requests } = await run(receipt())
    const registry = createVibaseRegistry().operations() as unknown as Array<{
      name: string
      scope?: { resource: string; action: string }
    }>
    const operationOf = (method: string, path: string) => {
      const pathname = path.split('?')[0]!
      const hit = Object.entries(builtInOperations as Record<string, { http: string; path: string }>).find(
        ([, e]) => e.http === method && new RegExp(`^${e.path.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(pathname),
      )
      if (!hit) throw new Error(`no operation for ${method} ${path}`)
      return hit[0]
    }
    // The delivery scope, the read scope of the event type `on` names, and the scopes of the calls.
    const needed = new Set<string>([WEBHOOK_DELIVERY_SCOPE_STRING, 'inbound_webhooks:read'])
    for (const r of requests) {
      const op = registry.find((x) => x.name === operationOf(r.method, r.path))
      if (!op?.scope) throw new Error(`${r.method} ${r.path} has no scope in the registry`)
      needed.add(`${op.scope.resource}:${op.scope.action}`)
    }
    expect([...automation.scopes].sort()).toEqual([...needed].sort())
  })
})
