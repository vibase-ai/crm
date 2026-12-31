// @vibase/connector-zernio-dms (CHN213 D12-D17): a WhatsApp Business number in a Zernio workspace, captured and answered through Zernio. Provider `zernio`; connector `zernio-dms`.
// Every new message arrives from Zernio's v2 webhook (`message.received` and `message.sent`, signed as Standard Webhooks) and is captured as a `whatsapp` message; `messages.send` replies in the conversation. No contact is made for an unknown
// number (the owner opts in with `connections.update`). A connection's history arrives through the `backfill` Workflow started by `connected`; an hourly `sweep` catches what a webhook missed and reads the account's health (CHN1126).
import { defineConnector, defineProvider } from '@vibase/connector'
import { connect } from './connect.js'
import { connected } from './connected.js'
import { handle } from './handle.js'
import { ingress } from './ingress.js'
import { reconcile, send } from './send.js'
import { syncNow } from './sync-now.js'
import { dispatchSweeps } from './tick.js'
import { Backfill, Sweep } from './workflows.js'

const provider = defineProvider({
  id: 'zernio',
  settings: [
    { name: 'api_key', secret: true, required: true },
    {
      name: 'webhook_secret',
      secret: true,
      required: true,
      // Names the setting, never the value.
      check: (value) => (value.startsWith('whsec_') ? undefined : 'webhook_secret must start with whsec_'),
    },
  ],
  ingress: (request, settings) => ingress(request, settings),
})

export default defineConnector({
  id: 'zernio-dms',
  provider,
  channels: ['whatsapp'],
  capabilities: ['capture', 'send'],
  address_kind: 'phone',
  contact_creation: 'none',
  receives: { where: { platform: ['whatsapp'] } },
  connect,
  connected,
  sync: (connection, host) => syncNow(connection, host),
  handle,
  send,
  reconcile,
  workflows: { backfill: Backfill, sweep: Sweep },
  tick: { every_minutes: 60, run: (host) => dispatchSweeps(host) },
})
