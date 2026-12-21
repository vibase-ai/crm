// The sandbox steps of `release:check` ([[CHN1071]] D4, D6): the generic check of an installable connector package ([[API1099]] 1099.2) over the sandbox, with its own consumer.
import { checkInstallableConnectorTarball, installableInstalledProblems } from './connector-packages-check.js'
import { SANDBOX } from './connector-packages.js'

export const sandboxInstalledProblems = (modulesDir: string): string[] =>
  installableInstalledProblems(SANDBOX, modulesDir)

const RUNTIME_CONSUMER = `import sandbox from '@vibase/connector-sandbox'
const sent = []
const meetings = []
const host = {
  capture: async (id, messages) => { sent.push([id, messages]); return { captured: messages.length, existing: 0, skipped: 0 } },
  captureEvents: async (id, events) => { meetings.push([id, events]); return { created: events.length, updated: 0, unchanged: 0, skipped: {}, failed: 0 } },
}
await sandbox.inject({ connection_id: 'c', from: { address: 'a@b.test' }, to: ['o@s.test'], subject: 's', text: 't', occurred_at: '2026-12-01T10:00:00.000Z' }, host)
await sandbox.injectCalendarEvent({ connection_id: 'c', status: 'confirmed', start_at: '2026-12-15T10:00:00.000Z', end_at: '2026-12-15T10:30:00.000Z', attendees: [] }, host)
const out = {
  kind: sandbox.kind,
  id: sandbox.id,
  provider: sandbox.provider.id,
  channels: sandbox.channels.join(),
  capabilities: sandbox.capabilities.join(),
  injected: sent.length === 1 && sent[0][1][0].external_id.endsWith('@sandbox.invalid'),
  meeting: meetings.length === 1 && meetings[0][1][0].ical_uid.endsWith('@sandbox.invalid'),
  connected: (await sandbox.connect({ address: 'Ann@Example.test', capabilities: ['capture'] })).account_id,
}
console.log(JSON.stringify(out))
`

export function checkSandboxTarball(o: {
  tarball: string
  connectorTarball: string
  root: string
  version: string
  kitVersion: string
  databaseIds: string[]
  log: (line: string) => void
}): void {
  checkInstallableConnectorTarball(SANDBOX, {
    ...o,
    consumer: {
      script: RUNTIME_CONSUMER,
      judge: (ran) =>
        ran.kind !== 'vibase.connector' ||
        ran.id !== 'sandbox' ||
        ran.provider !== 'sandbox' ||
        ran.channels !== 'email,calendar' ||
        ran.capabilities !== 'capture,send' ||
        ran.injected !== true ||
        ran.meeting !== true ||
        ran.connected !== 'ann@example.test'
          ? JSON.stringify(ran)
          : null,
      passed:
        'sandbox runtime: id sandbox, provider sandbox, email and calendar, capture and send; inject captures one message at sandbox.invalid and injectCalendarEvent one meeting; connect lower-cases the address',
    },
  })
}
