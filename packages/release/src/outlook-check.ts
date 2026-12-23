// The Outlook connector's steps of `release:check` ([[CHN1133]]): the generic check of an installable connector package over `@vibase/connector-outlook`, with a consumer that loads the installed package in Node, reads its declaration, runs its provider's
// ingress (Graph's validation handshake and a notification) and `handle` for a notification whose `clientState` matches the connection's and one that does not.
import { checkInstallableConnectorTarball } from './connector-packages-check.js'
import { OUTLOOK } from './connector-packages.js'

/** Run from the install directory: the installed package's declaration is the one D13 lists (a connector with `authorize` and `complete`, two Workflows, a 15-minute tick, `send` and `reconcile`); the ingress answers Graph's `validationToken` handshake as plain text and turns a notification into a provider event; `handle` starts a `sync` for a matching `clientState` and nothing for another. */
const RUNTIME_CONSUMER = `import outlook from '@vibase/connector-outlook'
const url = (q) => 'https://example.test/connectors/microsoft/notifications?connection=conn1' + q
const handshake = await outlook.provider.ingress(new Request(url('&validationToken=Validation%3A+it+works'), { method: 'POST' }), {})
const notified = await outlook.provider.ingress(new Request(url(''), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: [{ subscriptionId: 's1', clientState: 'cs-secret', changeType: 'created', resource: 'users/u/messages/M1', resourceData: { id: 'M1' } }] }) }), {})
const created = []
const host = (state) => ({
  connections: async () => [{ id: 'conn1', account_id: 'a1', capabilities: ['capture', 'send'], status: 'active', address: 'ann@contoso.com' }],
  credentials: async () => ({ refresh_token: 'rt', client_state: state }),
  workflow: (name) => ({ create: async (o) => { created.push(name + ':' + o.params.connection_id) }, get: async () => ({}) }),
})
const event = notified.events && notified.events[0]
if (event) await outlook.handle(event, host('cs-secret'))
const afterGood = created.length
if (event) await outlook.handle({ ...event, client_state: 'wrong' }, host('cs-secret'))
console.log(JSON.stringify({
  kind: outlook.kind,
  id: outlook.id,
  provider: outlook.provider.id,
  settings: outlook.provider.settings.map((s) => s.name + (s.secret ? ':secret' : '')).join(),
  channels: outlook.channels.join(),
  capabilities: outlook.capabilities.join(),
  contactCreation: outlook.contact_creation,
  claim: JSON.stringify(outlook.receives),
  oauth: typeof outlook.authorize === 'function' && typeof outlook.complete === 'function' && outlook.connect === undefined,
  handlers: ['connected', 'handle', 'send', 'reconcile'].every((h) => typeof outlook[h] === 'function'),
  workflows: Object.keys(outlook.workflows || {}).sort().join(),
  tick: outlook.tick && outlook.tick.every_minutes,
  handshake: handshake.respond ? handshake.respond.status + ':' + handshake.respond.content_type + ':' + handshake.respond.body : 'none',
  started: created.slice(0, afterGood).join(),
  dropped: created.length === afterGood,
}))
`

export function checkOutlookTarball(o: {
  tarball: string
  connectorTarball: string
  root: string
  version: string
  kitVersion: string
  databaseIds: string[]
  log: (line: string) => void
}): void {
  checkInstallableConnectorTarball(OUTLOOK, {
    ...o,
    consumer: {
      script: RUNTIME_CONSUMER,
      judge: (ran) =>
        ran.kind !== 'vibase.connector' ||
        ran.id !== 'outlook' ||
        ran.provider !== 'microsoft' ||
        ran.settings !== 'client_id,client_secret:secret,tenant' ||
        ran.channels !== 'email' ||
        ran.capabilities !== 'capture,send' ||
        ran.contactCreation !== 'sent' ||
        ran.claim !== '{"where":{"kind":["mail"]}}' ||
        ran.oauth !== true ||
        ran.handlers !== true ||
        ran.workflows !== 'maintain,sync' ||
        ran.tick !== 15 ||
        ran.handshake !== '200:text/plain:Validation: it works' ||
        ran.started !== 'sync:conn1' ||
        ran.dropped !== true
          ? JSON.stringify(ran)
          : null,
      passed:
        'outlook runtime: id outlook, provider microsoft with client_id, client_secret and tenant, email capture and send, authorize and complete (no direct connect), two Workflows and a 15-minute tick; Graph’s validation handshake is answered 200 text/plain, a notification with the connection’s clientState starts a sync and one with another is dropped',
    },
  })
}
