// @vibase/connector-outlook (CHN211): a Microsoft 365 or Outlook.com mailbox, connected through the browser (OAuth) and read and sent through Microsoft Graph. Provider `microsoft`; connector `outlook`.
// This cycle (CHN1131, D12-D15) connects a mailbox and keeps its tokens healthy; capture, backfill and push arrive with #1132 and send with #1133. Until then a connected mailbox sits `active` and captures nothing, and `handle` and `send` are
// honest stand-ins the deploy's static checks need (a connector with the capture and send capabilities declares a handler for each).
import { defineConnector, defineProvider } from '@vibase/connector'
import { authorize } from './authorize.js'
import { complete } from './complete.js'
import { microsoftSettings } from './settings.js'

const provider = defineProvider({ id: 'microsoft', settings: microsoftSettings })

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
  // #1132: Graph's change notifications (the provider's ingress) arrive here.
  handle: () => undefined,
  // #1133: the draft send. Until then it refuses without touching Microsoft.
  send: () => ({ kind: 'not_sent', code: 'provider_rejected', message: 'sending from Outlook is not available yet' }),
})
