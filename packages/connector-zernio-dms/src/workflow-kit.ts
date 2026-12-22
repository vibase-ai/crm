// Shared setup of the Workflow suites (CHN1126): a fake host with the connector's two Workflows, an event, and a run of a whole chain. Not part of the shipped package.
import {
  createFakeHost,
  type ConnectionStatus,
  type ConnectorHost,
  type FakeConnection,
  type FakeHost,
} from '@vibase/connector'
import { type BackfillEvent, runBackfill } from './backfill.js'
import { createFakeStep, type FakeStep, type FakeStepOptions } from './fake-step.js'
import { ACCOUNT_ID, API_KEY, OWN_NUMBER, WEBHOOK_SECRET } from './fixtures.js'
import type { RunSummary } from './step.js'
import { runSweep } from './sweep.js'

export const NOW = new Date('2026-12-10T12:00:00.000Z')

export function makeHost(status: ConnectionStatus = 'active', over: Partial<FakeConnection> = {}): FakeHost {
  return createFakeHost({
    connections: [
      { id: 'c1', account_id: ACCOUNT_ID, capabilities: ['capture', 'send'], address: OWN_NUMBER, status, ...over },
    ],
    settings: { api_key: API_KEY, webhook_secret: WEBHOOK_SECRET },
    channels: ['whatsapp'],
    workflows: ['backfill', 'sweep'],
  })
}

export const event = (payload: unknown, instanceId = 'c1', timestamp = NOW): BackfillEvent => ({
  payload,
  timestamp,
  instanceId,
})

export async function backfill(host: ConnectorHost, payload: unknown = { connection_id: 'c1' }, step?: FakeStep) {
  const s = step ?? createFakeStep()
  const out = await runBackfill(event(payload), s.step, host)
  return { out, step: s }
}

export async function sweep(
  host: ConnectorHost,
  payload: unknown = { connection_id: 'c1' },
  options?: FakeStepOptions,
) {
  const s = createFakeStep(options)
  const out = await runSweep(event(payload), s.step, host)
  return { out, step: s }
}

/** Runs a backfill and every instance it chains to, as Cloudflare would start them: each from the params the last one created. */
export async function backfillChain(host: FakeHost, max = 20) {
  const instances: Array<{ out: RunSummary; step: FakeStep; payload: unknown }> = []
  let payload: unknown = { connection_id: 'c1' }
  let seen = 0
  for (let n = 0; n < max; n++) {
    const s = createFakeStep()
    const out = await runBackfill(event(payload, `c1-${n}`), s.step, host)
    instances.push({ out, step: s, payload })
    const created = host.recorded.workflowCreations.slice(seen)
    seen = host.recorded.workflowCreations.length
    if (out.ended !== 'chained') break
    payload = created.at(-1)!.options!.params
  }
  return instances
}

export const countedSteps = (s: FakeStep): number => s.log.length
