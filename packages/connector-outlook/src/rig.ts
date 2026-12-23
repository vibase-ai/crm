// Shared setup of the CHN1132 suites: a fake Microsoft with a mailbox, a fake host with the connector's two Workflows, a Graph helper over the fake, and message factories. Not part of the shipped package.
import { createFakeHost, type FakeConnection, type FakeHost } from '@vibase/connector'
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, createFakeMicrosoft, type FakeAccount } from './fake-microsoft.js'
import { createFakeMailbox, type FakeFolder } from './fake-mailbox.js'
import type { FakeMessage } from './fixtures.js'
import { createGraph } from './graph.js'

export const ANN: FakeAccount = { id: 'ann-id', mail: 'ann@contoso.com', userPrincipalName: 'ann@contoso.com' }
export const NOTIFICATION_URL = 'https://crm.example.test/connectors/microsoft/notifications'
export const CLIENT_STATE = 'client-state-secret-value'
export const T0 = Date.parse('2026-12-22T10:00:00.000Z')
export const MINUTE = 60_000
export const DAY = 86_400_000

export interface RigOptions {
  connections?: FakeConnection[]
  credential?: Record<string, unknown> | null
}

export function rig(o: RigOptions = {}) {
  const clock = { now: T0 }
  const ms = createFakeMicrosoft({ now: () => clock.now })
  const mailbox = createFakeMailbox(ms, { now: () => clock.now })
  const credential =
    o.credential === null
      ? undefined
      : {
          refresh_token: ms.issueRefreshToken(ANN),
          client_state: CLIENT_STATE,
          notification_url: NOTIFICATION_URL,
          refreshed_at: new Date(T0).toISOString(),
          ...o.credential,
        }
  const host: FakeHost = createFakeHost({
    connections: o.connections ?? [
      { id: 'c1', account_id: ANN.id, capabilities: ['capture', 'send'], address: 'ann@contoso.com' },
    ],
    settings: { client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET },
    ...(credential === undefined ? {} : { credentials: { c1: credential } }),
    channels: ['email'],
    workflows: ['sync', 'maintain'],
  })
  const graph = createGraph({ fetch: ms.fetch, now: () => clock.now })
  const deps = { graph, now: () => clock.now }
  return { clock, ms, mailbox, host, graph, deps, credential }
}
export type Rig = ReturnType<typeof rig>

let seq = 0
/** A message of Ann's mailbox: inbox mail from Bob to Ann received `ageMs` before T0, unless overridden. */
export function message(over: Partial<FakeMessage> & { ageMs?: number } = {}): FakeMessage {
  const n = ++seq
  const received = new Date(T0 - (over.ageMs ?? 1000 * n)).toISOString()
  const { ageMs: _age, ...rest } = over
  return {
    id: `M${n}`,
    conversationId: `conv-${n}`,
    internetMessageId: `<m${n}@contoso.test>`,
    subject: `Subject ${n}`,
    receivedDateTime: received,
    sentDateTime: received,
    from: { name: 'Bob', address: 'bob@example.test' },
    to: [{ name: 'Ann', address: 'ann@contoso.com' }],
    body: { contentType: 'text', content: `body ${n}` },
    mime: `Message-ID: <m${n}@contoso.test>\r\nSubject: Subject ${n}\r\n\r\nbody ${n}\r\n`,
    ...rest,
  }
}
export const resetMessages = (): void => {
  seq = 0
}

/** `n` messages in a folder, oldest id first. */
export function fill(
  r: Rig,
  folder: FakeFolder,
  n: number,
  over: Partial<FakeMessage> & { ageMs?: number } = {},
): FakeMessage[] {
  const out: FakeMessage[] = []
  for (let i = 0; i < n; i++) {
    const m = message(over)
    r.mailbox.add(ANN.id, folder, m)
    out.push(m)
  }
  return out
}
