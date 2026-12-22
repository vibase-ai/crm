// The Zernio DM connector's steps of `release:check` ([[CHN213]]): the generic check of an installable connector package over `@vibase/connector-zernio-dms`, with a consumer that signs a delivery the way Zernio's v2 webhooks do, runs the installed
// ingress and `handle`, and reads the declaration.
import { checkInstallableConnectorTarball } from './connector-packages-check.js'
import { ZERNIO_DMS } from './connector-packages.js'

/** Run from the install directory: the installed package's provider verifies a delivery signed with node:crypto over its exact bytes and refuses another key; `handle` captures the message on the connection of its account, as a whatsapp message. */
const RUNTIME_CONSUMER = `import { createHmac } from 'node:crypto'
import zernio from '@vibase/connector-zernio-dms'
const key = Buffer.from('a-test-signing-key-0123456789abcd')
const secret = 'whsec_' + key.toString('base64')
const body = JSON.stringify({ id: 'evt_1', type: 'message.received', apiVersion: 2, createdAt: '2026-12-01T09:00:00Z', data: { conversation: { id: 'conv1', participantId: '14155550142', platformConversationId: '14155550142' }, object: { id: 'wamid.X1', conversationId: 'conv1', accountId: 'acct1', platform: 'whatsapp', direction: 'incoming', message: 'hello', senderPhoneNumber: '+14155550142', sentAt: '2026-12-01T09:00:00Z' } } })
const ts = String(Math.floor(Date.now() / 1000))
const sign = (k) => 'v1,' + createHmac('sha256', k).update('m1.' + ts + '.' + body).digest('base64')
const request = (signature) => new Request('https://example.test/connectors/zernio/webhooks', { method: 'POST', headers: { 'webhook-id': 'm1', 'webhook-timestamp': ts, 'webhook-signature': signature }, body })
const settings = { webhook_secret: secret }
const good = await zernio.provider.ingress(request(sign(key)), settings)
const forged = await zernio.provider.ingress(request(sign(Buffer.from('another-key'))), settings)
const captured = []
const host = {
  connections: async () => [{ id: 'conn1', account_id: 'acct1', capabilities: ['capture'], address: '+14155550100' }],
  settings: async () => ({}),
  capture: async (id, messages) => { captured.push([id, messages]); return { captured: messages.length, existing: 0, skipped: 0 } },
}
await zernio.handle(good.events[0], host)
const first = captured[0] && captured[0][1][0]
console.log(JSON.stringify({
  kind: zernio.kind,
  id: zernio.id,
  provider: zernio.provider.id,
  settings: zernio.provider.settings.map((s) => s.name + (s.secret ? ':secret' : '')).join(),
  channels: zernio.channels.join(),
  capabilities: zernio.capabilities.join(),
  addressKind: zernio.address_kind,
  contactCreation: zernio.contact_creation,
  claim: JSON.stringify(zernio.receives),
  handlers: ['connect', 'handle', 'send', 'reconcile'].every((h) => typeof zernio[h] === 'function'),
  signed: Array.isArray(good.events) && good.events.length === 1,
  forged: forged.refused ? forged.refused.status + ':' + forged.refused.code : 'accepted',
  captured: first ? [captured[0][0], first.channel, first.provider_message_id, first.participants.map((p) => p.value).join()].join('|') : null,
}))
`

export function checkZernioDmsTarball(o: {
  tarball: string
  connectorTarball: string
  root: string
  version: string
  kitVersion: string
  databaseIds: string[]
  log: (line: string) => void
}): void {
  checkInstallableConnectorTarball(ZERNIO_DMS, {
    ...o,
    consumer: {
      script: RUNTIME_CONSUMER,
      judge: (ran) =>
        ran.kind !== 'vibase.connector' ||
        ran.id !== 'zernio-dms' ||
        ran.provider !== 'zernio' ||
        ran.settings !== 'api_key:secret,webhook_secret:secret' ||
        ran.channels !== 'whatsapp' ||
        ran.capabilities !== 'capture,send' ||
        ran.addressKind !== 'phone' ||
        ran.contactCreation !== 'none' ||
        ran.claim !== '{"where":{"platform":["whatsapp"]}}' ||
        ran.handlers !== true ||
        ran.signed !== true ||
        ran.forged !== '401:invalid_signature' ||
        ran.captured !== 'conn1|whatsapp|wamid.X1|+14155550142,+14155550100'
          ? JSON.stringify(ran)
          : null,
      passed:
        'zernio-dms runtime: id zernio-dms, provider zernio with its two secret settings, whatsapp capture and send on a phone address, no contacts; a delivery signed over its exact bytes verifies and a forged one is 401 invalid_signature; handle captures the message on the connection of its account',
    },
  })
}
