// Type-level tests (CHN1066 D4), run by `pnpm -C packages/connector typecheck`. Each negative has a positive sibling.
import { defineConnector, defineProvider } from './index.js'
import type { ConnectAnswer, ConnectInput } from './index.js'

const provider = defineProvider({ id: 'acme' })
const connect = async (input: ConnectInput): Promise<ConnectAnswer> => ({
  account_id: input.address,
  capabilities: input.capabilities,
})

export const ok = defineConnector({
  id: 'acme-mail',
  provider,
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect,
})
export const emptyCapabilities = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  // @ts-expect-error a connector declares at least one capability
  capabilities: [],
  connect,
})
export const unknownCapability = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  // @ts-expect-error not a capability
  capabilities: ['teleport'],
  connect,
})
export const unknownChannel = defineConnector({
  id: 'x',
  provider,
  // @ts-expect-error form is core's own channel and no connector carries it
  channels: ['form'],
  capabilities: ['capture'],
  connect,
})

// CHN1070 group 2 (1069.3): the handlers are typed. Each negative has the positive sibling above or below it.
import type { CapturedMessage, ConnectorHost, IngressResult } from './index.js'

export const typedConnect = defineConnector({
  id: 'typed',
  provider,
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
  send: async (input, host) => {
    void input.connection_id
    void (await host.connections())
    return { kind: 'sent', result: {} }
  },
  inject: async (input, host) => {
    void input.subject
    void host
  },
  reconcile: async (input, host) => {
    void input.client_ref
    void host
    return { kind: 'not_found' }
  },
  disconnected: async (connection) => {
    void connection.id
  },
})
export const refusingConnect = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect: async () => ({ refused: { code: 'no', message: 'no' } }),
})
export const badConnect = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  // @ts-expect-error connect answers an account or a refusal, never a bare string
  connect: async () => 'ok',
})
export const sendWithoutHost = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['send'],
  connect,
  // @ts-expect-error send's second argument is the host, not a string
  send: async (_input: { connection_id: string }, _host: string) => ({ kind: 'sent', result: {} }),
})
export const injectWithoutHost = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  // @ts-expect-error inject's second argument is the host, not a number
  inject: async (_input: { subject: string }, _host: number) => undefined,
})

const base = {
  provider_thread_id: 't',
  external_id: '<a@x>',
  in_reply_to: null,
  thread_hints: [],
  occurred_at: '2026-12-01T00:00:00.000Z',
  subject: null,
  participants: [{ kind: 'email', value: 'a@x.test', role: 'from' }],
  sent_by_connection: false,
  text: 'hi',
  attachments: [],
  original: { bytes: new Uint8Array(), ext: 'eml', content_type: 'message/rfc822' },
} as const
export const fullMessage: CapturedMessage = { ...base, provider_message_id: 'p1' }
// @ts-expect-error a captured message names its provider message id
export const noProviderId: CapturedMessage = { ...base }
export const stringBytes: CapturedMessage = {
  ...base,
  provider_message_id: 'p1',
  // @ts-expect-error the raw original is bytes, not a string
  original: { bytes: 'raw', ext: 'eml', content_type: 'message/rfc822' },
}
export const stringAttachment: CapturedMessage = {
  ...base,
  provider_message_id: 'p1',
  // @ts-expect-error an attachment carries its bytes
  attachments: [{ mime_type: 'text/plain', bytes: 'abc' }],
}
export async function hostTyped(host: ConnectorHost): Promise<void> {
  await host.capture('c', [fullMessage])
  // @ts-expect-error a status is one of the three the host accepts
  await host.setStatus('c', 'closed')
}

// CHN1152 (D3): `recordSync` takes a success or a failure with a code, and nothing else.
export async function recordSyncTyped(host: ConnectorHost): Promise<void> {
  await host.recordSync('c', { ok: true })
  await host.recordSync('c', { ok: false, code: 'zernio_unreachable' })
  // @ts-expect-error a failure carries its code
  await host.recordSync('c', { ok: false })
  // @ts-expect-error a success is a boolean true, not a string
  await host.recordSync('c', { ok: 'yes' })
}

// CHN1131 ([[CHN211]] D9-D11): `known`, `cursor` and `setCursor` are typed, and an ingress may answer the request itself.
export async function syncHelpersTyped(host: ConnectorHost): Promise<void> {
  const ids: string[] = await host.known('c', ['m1'])
  const value: string | null = await host.cursor('c', 'inbox')
  await host.setCursor('c', 'inbox', 'next')
  await host.setCursor('c', 'inbox', null)
  // @ts-expect-error a cursor value is a string or null
  await host.setCursor('c', 'inbox', 5)
  // @ts-expect-error the ids are strings
  await host.known('c', [1])
  void [ids, value]
}
export const validation: IngressResult = {
  events: [],
  respond: { status: 200, content_type: 'text/plain', body: 'token' },
}
export const badRespond: IngressResult = {
  events: [],
  // @ts-expect-error a respond names status, content_type and body
  respond: { status: 200, body: 'token' },
}

// CHN1072 group 6: Workflow classes and ticks are typed at the call site; the fake host assigns to ConnectorHost.
import { createFakeHost } from './index.js'

export class GoodFlow {
  async run(_event: unknown, _step: unknown, host: ConnectorHost): Promise<number> {
    await host.workflow('x').create({ params: { a: 1 } })
    return (await host.connections()).length
  }
}
export class OtherHostFlow {
  async run(_event: unknown, _step: unknown, host: string): Promise<number> {
    return host.length
  }
}
export const withWorkflow = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  workflows: { good: GoodFlow },
  tick: {
    every_minutes: 5,
    run: async (host) => {
      void (await host.connections())
    },
  },
})
export const workflowOfAnotherHost = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  // @ts-expect-error a Workflow's run takes the connector host as its third argument, not a string
  workflows: { bad: OtherHostFlow },
})
export const tickWithoutHost = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  // @ts-expect-error a tick's run is given the host, not a string
  tick: { every_minutes: 5, run: async (_h: string) => undefined },
})
export const tickWithoutRun = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  // @ts-expect-error a tick has a run
  tick: { every_minutes: 5 },
})
export const tickMinutesString = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  // @ts-expect-error every_minutes is a number
  tick: { every_minutes: '5', run: async () => undefined },
})
export const fakeIsAHost: ConnectorHost = createFakeHost()
// @ts-expect-error a fake host missing a ConnectorHost method (workflow) does not assign
export const incompleteHost: ConnectorHost = {
  capture: async () => ({ captured: 0, existing: 0, skipped: 0 }),
  setStatus: async () => undefined,
  recordSync: async () => undefined,
  connections: async () => [],
  settings: async () => ({}),
  credentials: async () => null,
  storeCredential: async () => undefined,
}

// API1093 group 1 (D33): a connector may only contribute presets; the declaration has `connect` or `inbound`; presets are typed. Each negative has a positive sibling.
import type { InboundVerifyInput } from './index.js'

export const presetOnly = defineConnector({
  id: 'tally',
  provider,
  inbound: {
    tally: {
      verify: async (input: InboundVerifyInput) => input.secrets[0] !== undefined && input.body.byteLength > 0,
      event_id: { field: 'eventId' },
      unsigned: true,
      normalize: (body) => ({ form: body.content_type, answers: [{ name: 'a', value: ['b'] }] }),
    },
  },
})
export const presetData = defineConnector({
  id: 'acme-forms',
  provider,
  inbound: {
    'acme-1': {
      verify: { scheme: 'hmac', signature_header: 'X-Sig', signature_encoding: 'hex', signature_prefix: 'sha256=' },
    },
    std: { verify: { scheme: 'standard_webhooks' }, event_id: { header: 'webhook-id' } },
  },
})
export const connectableWithPresets = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  inbound: { acme: { verify: { scheme: 'hmac_timestamped', signature_header: 'Sig' } } },
})
// @ts-expect-error a declaration has connect or inbound
export const neither = defineConnector({ id: 'x', provider })
// @ts-expect-error a connector without connect declares no channels or capabilities
export const channelsWithoutConnect = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  inbound: { a: { verify: async () => true } },
})
export const callbackWrongArgument = defineConnector({
  id: 'x',
  provider,
  inbound: {
    // @ts-expect-error a verify callback is given the input object, not a string
    a: { verify: async (_input: string) => true },
  },
})
export const callbackWrongAnswer = defineConnector({
  id: 'x',
  provider,
  inbound: {
    // @ts-expect-error a verify callback answers a boolean
    a: { verify: async () => 'yes' },
  },
})
export const keyUpperCase = defineConnector({
  id: 'x',
  provider,
  inbound: {
    // @ts-expect-error an integration name is lower case
    Tally: { verify: async () => true },
  },
})
export const keyLeadingDigit = defineConnector({
  id: 'x',
  provider,
  inbound: {
    // @ts-expect-error an integration name starts with a letter
    '1tally': { verify: async () => true },
  },
})
export const keyUnderscore = defineConnector({
  id: 'x',
  provider,
  inbound: {
    // @ts-expect-error an integration name has no underscore
    tally_forms: { verify: async () => true },
  },
})
export const keyTooLong = defineConnector({
  id: 'x',
  provider,
  inbound: {
    // @ts-expect-error an integration name is at most 40 characters
    aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { verify: async () => true },
  },
})
export const keyAtLimit = defineConnector({
  id: 'x',
  provider,
  inbound: { aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { verify: async () => true } },
})
export const dataSchemeUnknown = defineConnector({
  id: 'x',
  provider,
  inbound: {
    // @ts-expect-error scheme is one of D8's data schemes
    a: { verify: { scheme: 'url_token' } },
  },
})
export const answersNotList = defineConnector({
  id: 'x',
  provider,
  inbound: {
    // @ts-expect-error a normalizer answers a list of answers
    a: { verify: async () => true, normalize: () => ({ answers: 'x' }) },
  },
})

// [[CHN213]] D3 to D6: the whatsapp channel, the address kind, the default contact policy and a message's channel. Each negative has its positive sibling.
export const dmConnector = defineConnector({
  id: 'dm',
  provider,
  channels: ['whatsapp'],
  capabilities: ['capture'],
  address_kind: 'phone',
  contact_creation: 'none',
  connect,
})
export const badAddressKind = defineConnector({
  id: 'x',
  provider,
  channels: ['whatsapp'],
  capabilities: ['capture'],
  // @ts-expect-error an address is an email or a phone number
  address_kind: 'handle',
  connect,
})
export const badContactCreation = defineConnector({
  id: 'x',
  provider,
  channels: ['whatsapp'],
  capabilities: ['capture'],
  // @ts-expect-error a contact policy is none, sent or sent_and_received
  contact_creation: 'always',
  connect,
})
export const namedChannel: CapturedMessage = { ...base, provider_message_id: 'p1', channel: 'whatsapp' }
// @ts-expect-error nor calendar, which is a connector channel but not a message channel
export const calendarChannel: CapturedMessage = { ...base, provider_message_id: 'p1', channel: 'calendar' }
// @ts-expect-error a message's channel is a connector channel, never core's form channel
export const formChannel: CapturedMessage = { ...base, provider_message_id: 'p1', channel: 'form' }

// CHN1124 group 1 (D7, D8, D11): `connect` is given the host, `connected` is a hook, `HostConnection` names the account and `SendInput` its channel. Each negative has a positive sibling.
import type { ConnectedConnection, HostConnection, SendInput } from './index.js'

export const connectWithHost = defineConnector({
  id: 'x',
  provider,
  channels: ['whatsapp'],
  capabilities: ['capture', 'send'],
  connect: async (input, host) => {
    const settings = await host.settings()
    void (await host.connections()).map((c) => c.account_id)
    return { account_id: `${input.address}${settings.api_key ?? ''}`, capabilities: input.capabilities }
  },
  connected: async (connection, host) => {
    void connection.id
    void connection.account_id
    void connection.address
    void connection.capabilities
    void (await host.connections())
  },
})
export const connectOfOneArgument = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
})
export const connectedWithoutHost = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  connected: (connection: ConnectedConnection) => {
    void connection.id
  },
})
export const connectWrongHost = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  // @ts-expect-error connect's second argument is the connector host, not a string
  connect: async (input: ConnectInput, host: string) => ({ account_id: host, capabilities: input.capabilities }),
})
export const connectedWrongShape = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  // @ts-expect-error connected is given the connection, not its id
  connected: async (id: string) => void id,
})
export const connectedReadsUnknown = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  connected: async (connection) => {
    // @ts-expect-error a connected connection carries no status
    void connection.status
  },
})
export const hostConnection: HostConnection = { id: 'c', account_id: 'a', capabilities: ['capture'], status: 'active' }
// @ts-expect-error a host connection names its account
export const hostConnectionWithoutAccount: HostConnection = { id: 'c', capabilities: ['capture'], status: 'active' }
// @ts-expect-error a host connection names its status (CHN1126 1126.4)
export const hostConnectionWithoutStatus: HostConnection = { id: 'c', account_id: 'a', capabilities: ['capture'] }
// @ts-expect-error a status is one of the three
export const hostConnectionBadStatus: HostConnection = { id: 'c', account_id: 'a', capabilities: [], status: 'closed' }
export const sendInput: SendInput = {
  connection_id: 'c',
  channel: 'whatsapp',
  client_ref: 'r',
  post: {
    from: '+1',
    to: ['+2'],
    cc: [],
    bcc: [],
    subject: '',
    text: 't',
    client_ref: 'r',
    provider_thread_id: null,
    provider_anchor_id: null,
  },
}
// @ts-expect-error a send names its channel
export const sendInputWithoutChannel: SendInput = { ...sendInput, channel: undefined }
// @ts-expect-error a send's channel is a message channel, never calendar
export const sendInputCalendar: SendInput = { ...sendInput, channel: 'calendar' }

// CHN211 group 1 (D3): `authorize` and `complete` are the OAuth form of a connectable connector. A declaration has `connect`, or `authorize` with `complete`. Each negative has a positive sibling.
import type { AuthorizeAnswer, AuthorizeInput, CompleteAnswer, CompleteInput } from './index.js'

export const oauthConnector = defineConnector({
  id: 'oauth',
  provider,
  channels: ['email'],
  capabilities: ['capture', 'send'],
  authorize: async (input, host) => {
    void input.redirect_uri
    void input.state
    void input.code_challenge
    void input.capabilities
    void (await host.settings())
    return { url: `https://login.example.test/?state=${input.state}` }
  },
  complete: async (input, host) => {
    void input.code
    void input.redirect_uri
    void input.code_verifier
    void input.capabilities
    void (await host.settings())
    return {
      account_id: 'a',
      address: 'ann@example.test',
      display_name: 'Ann',
      capabilities: input.capabilities,
      credential: { refresh_token: 'r' },
    }
  },
  connected: async (connection) => {
    void connection.id
  },
})
export const oauthRefusals = defineConnector({
  id: 'oauth',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  authorize: async () => ({ refused: { code: 'settings_missing', message: 'set the client id' } }),
  complete: async () => ({ refused: { code: 'exchange_failed', message: 'no' } }),
})
const authorizeOf = (input: AuthorizeInput): AuthorizeAnswer => ({ url: input.state })
const completeOf = (input: CompleteInput): CompleteAnswer => ({
  account_id: input.code,
  address: 'a@example.test',
  capabilities: input.capabilities,
  credential: null,
})
export const oauthOneArgument = defineConnector({
  id: 'oauth',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  authorize: authorizeOf,
  complete: completeOf,
})
// @ts-expect-error authorize without complete is half a pair
export const authorizeOnly = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  authorize: async (input: AuthorizeInput) => ({ url: input.state }),
})
// @ts-expect-error complete without authorize is half a pair
export const completeOnly = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  complete: async (input: CompleteInput) => ({
    account_id: input.code,
    address: 'a@example.test',
    capabilities: input.capabilities,
    credential: {},
  }),
})
export const oauthBadAuthorize = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  // @ts-expect-error authorize answers a url or a refusal, never a bare string
  authorize: async () => 'https://login.example.test/',
  complete: completeOf,
})
export const oauthBadComplete = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  authorize: authorizeOf,
  // @ts-expect-error complete answers an account with its address and credential, or a refusal
  complete: async () => ({ account_id: 'a' }),
})
export const oauthWrongHost = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  // @ts-expect-error authorize's second argument is the connector host, not a string
  authorize: async (input: AuthorizeInput, host: string) => ({ url: `${input.state}${host}` }),
  complete: completeOf,
})
export const oauthReadsUnknown = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  authorize: async (input) => {
    // @ts-expect-error authorize is not given the code: the person has not been to the provider yet
    void input.code
    return { url: input.state }
  },
  complete: completeOf,
})

// [[CHN1178]] group 4 (D3): `sync` is optional on a connectable connector, takes the connection and the host, and is not a preset's.
export const withSync = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
  sync: async (connection, host) => {
    void connection.id
    void connection.account_id
    void connection.capabilities
    void (await host.connections())
  },
})
export const syncWrongShape = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
  // @ts-expect-error sync is given the connection, not its id
  sync: async (id: string) => void id,
})
