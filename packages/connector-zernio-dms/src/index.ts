// @vibase/connector-zernio-dms (CHN213 D12-D17): a WhatsApp Business number in a Zernio workspace, captured and answered through Zernio. Provider `zernio`; connector `zernio-dms`.
// Every new message arrives from Zernio's v2 webhook (`message.received` and `message.sent`, signed as Standard Webhooks) and is captured as a `whatsapp` message; `messages.send` replies in the conversation. No contact is made for an unknown
// number (the owner opts in with `connections.update`). History, the missed-event sweep and account health are the follow-up (CHN1126): until then a connection holds only the messages from the day it was connected.
import { defineConnector, defineProvider } from '@vibase/connector'
import { connect } from './connect.js'
import { handle } from './handle.js'
import { ingress } from './ingress.js'
import { reconcile, send } from './send.js'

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
  handle,
  send,
  reconcile,
})
