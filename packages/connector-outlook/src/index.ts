// @vibase/connector-outlook (CHN211): a Microsoft 365 or Outlook.com mailbox, connected through the browser (OAuth) and read and sent through Microsoft Graph. Provider `microsoft`; connector `outlook`.
// CHN1131 (D12-D15) connects a mailbox and keeps its tokens healthy; CHN1132 (D16-D20) captures its Inbox and Sent Items (the `sync` Workflow, a 30-day first round then Graph delta), keeps up by Graph push (provider ingress, `handle`, the two
// subscriptions `maintain` keeps) and by the 15-minute tick; send arrives with #1133 and is an honest stand-in until then (a connector with the send capability declares a handler).
import { defineConnector, defineProvider } from '@vibase/connector'
import { authorize } from './authorize.js'
import { complete } from './complete.js'
import { connected } from './connected.js'
import { handle } from './handle.js'
import { ingress } from './ingress.js'
import { microsoftSettings } from './settings.js'
import { dispatch } from './tick.js'
import { OutlookMaintain, OutlookSync } from './workflows.js'

const provider = defineProvider({
  id: 'microsoft',
  settings: microsoftSettings,
  ingress: (request, settings) => ingress(request, settings),
})

export default defineConnector({
  id: 'outlook',
  provider,
  channels: ['email'],
  capabilities: ['capture', 'send'],
  // CHN211 D14: Gmail's default (`sent`), spelled out so the two email sources are seen to behave alike.
  contact_creation: 'sent',
  receives: { where: { kind: ['mail'] } },
  authorize: (input, host) => authorize(input, host),
  complete: (input, host) => complete(input, host),
  connected: (connection, host) => connected(connection, host),
  // Graph's change notifications (the provider's ingress) arrive here.
  handle: (event, host) => handle(event, host),
  workflows: { sync: OutlookSync, maintain: OutlookMaintain },
  tick: { every_minutes: 15, run: (host) => dispatch(host) },
  // #1133: the draft send. Until then it refuses without touching Microsoft.
  send: () => ({ kind: 'not_sent', code: 'provider_rejected', message: 'sending from Outlook is not available yet' }),
})
