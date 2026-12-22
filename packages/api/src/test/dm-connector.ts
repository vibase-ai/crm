import { defineConnector, defineProvider, type ConnectorHost, type SendInput } from '@vibase/connector'

// [[CHN213]] [[CHN1124]]: the test-only fixture of a direct-message connector: one `whatsapp` channel, a phone number as its address and no contact creation by default (D6). It proves core's DM capture, connect hooks and
// DM replies before the real Zernio connector exists (#1125). Not shipped: nothing outside tests imports it.
export const DM_ID = 'dm-fixture'
export const DM_PROVIDER = 'dmfix'
export const dmProvider = defineProvider({ id: DM_PROVIDER })

/** What the fixture's default handlers saw, in order; `resetDm` clears it. */
export const dmCalls = {
  sent: [] as SendInput[],
  connected: [] as Array<{ connection: Record<string, unknown>; settings: Record<string, string> }>,
}
export const resetDm = (): void => {
  dmCalls.sent.length = 0
  dmCalls.connected.length = 0
}

/** `over` replaces any declared field (a test builds a connector carrying more channels, another address kind or another default policy). */
export const dmConnector = (over: Record<string, unknown> = {}) =>
  defineConnector({
    id: DM_ID,
    provider: dmProvider,
    channels: ['whatsapp'],
    capabilities: ['capture', 'send'],
    address_kind: 'phone',
    contact_creation: 'none',
    // The host is read when core gives one (an app built without a connector host gives none): `account_prefix`, a setting of this provider, prefixes the account.
    connect: (async (input: { address: string; capabilities: string[] }, host?: ConnectorHost) => {
      const settings = host ? await host.settings() : {}
      return {
        account_id: `${settings.account_prefix ?? ''}acct-${input.address}-${input.capabilities.join('+')}`,
        capabilities: input.capabilities,
      }
    }) as never,
    send: (async (input: SendInput) => {
      dmCalls.sent.push(input)
      return { kind: 'sent', result: { provider_message_id: `out-${dmCalls.sent.length}` } }
    }) as never,
    connected: (async (connection: Record<string, unknown>, host?: ConnectorHost) => {
      dmCalls.connected.push({ connection, settings: host ? await host.settings() : {} })
    }) as never,
    ...over,
  } as never)
