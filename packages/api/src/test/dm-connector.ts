import { defineConnector, defineProvider } from '@vibase/connector'

// [[CHN213]]: the test-only fixture of a direct-message connector: one `whatsapp` channel, a phone number as its address and no contact creation by default (D6). It proves core's DM capture before the real
// Zernio connector exists (#1125). Not shipped: nothing outside tests imports it.
export const DM_ID = 'dm-fixture'
export const DM_PROVIDER = 'dmfix'
export const dmProvider = defineProvider({ id: DM_PROVIDER })

/** `over` replaces any declared field (a test builds a connector carrying more channels, another address kind or another default policy). */
export const dmConnector = (over: Record<string, unknown> = {}) =>
  defineConnector({
    id: DM_ID,
    provider: dmProvider,
    channels: ['whatsapp'],
    capabilities: ['capture', 'send'],
    address_kind: 'phone',
    contact_creation: 'none',
    connect: (async (input: { address: string; capabilities: string[] }) => ({
      account_id: `acct-${input.address}-${input.capabilities.join('+')}`,
      capabilities: input.capabilities,
    })) as never,
    ...over,
  } as never)
