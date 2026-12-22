// `connect` (CHN213 D14): the workspace's accounts are listed and the connected WhatsApp account whose number is the address is the connection's account. The owner connects by the number they know; Zernio's id is found, not typed.
import type { ConnectAnswer, ConnectInput, ConnectorHost } from '@vibase/connector'
import { callZernio, digitsOf, isRecord, type ZernioJson } from './zernio.js'

const refuse = (code: string, message: string): ConnectAnswer => ({ refused: { code, message } })
/** Pages of 100 accounts: a workspace with more than this many WhatsApp accounts is not one this connector meets. */
const MAX_PAGES = 10

export async function connect(input: ConnectInput, host: ConnectorHost): Promise<ConnectAnswer> {
  const settings = await host.settings()
  const key = settings.api_key
  if (key === undefined || key === '')
    return refuse(
      'settings_missing',
      'the Zernio api_key setting is not set: the owner sets it before a number is connected',
    )
  const wanted = digitsOf(input.address)
  let found: ZernioJson | undefined
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES && found === undefined; page++) {
    const res = await callZernio(key, 'GET', '/accounts', {
      query: { platform: 'whatsapp', limit: '100', ...(cursor === undefined ? {} : { cursor }) },
    })
    if (res.kind === 'network' || res.status >= 500)
      return refuse('zernio_unreachable', 'Zernio did not answer: try again in a moment')
    // D14 leaves a rejected key open: it is the owner's setting to fix, so it has a code of its own (the one D20 uses for it).
    if (res.status === 401)
      return refuse('zernio_key_rejected', 'Zernio rejected the api_key setting: check the key in the Zernio workspace')
    if (res.status !== 200 || !isRecord(res.body) || !Array.isArray(res.body.data))
      return refuse('zernio_unreachable', 'Zernio answered something this connector cannot read')
    found = res.body.data.find(
      (a): a is ZernioJson =>
        isRecord(a) && a.platform === 'whatsapp' && typeof a.username === 'string' && digitsOf(a.username) === wanted,
    )
    const next = isRecord(res.body.pagination) ? res.body.pagination.nextCursor : null
    if (typeof next !== 'string' || next === '') break
    cursor = next
  }
  const live = found !== undefined && found.isActive !== false && found.status !== 'disconnected'
  if (found === undefined || !live || typeof found.id !== 'string')
    return refuse('account_not_found', 'no connected WhatsApp account with this number in the Zernio workspace')
  if (found.needsReconnection === true)
    return refuse(
      'account_needs_reconnection',
      'Zernio says this WhatsApp account needs to be reconnected: reconnect it in Zernio, then connect it here',
    )
  return {
    account_id: found.id,
    ...(typeof found.displayName === 'string' && found.displayName !== '' ? { display_name: found.displayName } : {}),
    capabilities: input.capabilities,
  }
}
