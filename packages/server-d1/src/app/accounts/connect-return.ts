// [[UI467]] D4, P2 ([[UI458]]): the connect return. The Gmail callback sends the browser back with `connection_id` or `error`; the page reads both, removes them from the URL and says what happened.
// The table is app code, equal to `@vibase/api`'s `CONNECT_ERROR_TEXT` (a node test compares codes and sentences): the browser bundle never imports `@vibase/api`.
export const CONNECT_ERROR_TEXT: Record<string, string> = {
  state_invalid: 'This connect link is invalid or has expired. Start again.',
  consent_denied: 'The connection was cancelled at Google. Nothing was connected.',
  scope_missing: 'Gmail access was not granted. Start again and leave the Gmail permission ticked.',
  not_a_member: 'Your account is not allowed to connect a mailbox to this workspace.',
  session_mismatch:
    'Sign in to this workspace in this browser as the person who started the connection, then start again.',
  exchange_failed: 'Google did not complete the connection. Start again.',
  temporarily_unavailable: 'The connection could not be completed right now. Try again in a minute.',
  purge_in_progress: 'This mailbox is being removed from the workspace. Connect it again once that has finished.',
  capture_owned:
    'Another connection in this workspace already captures this mailbox. Disconnect it first, or connect it without capture.',
  connector_failed:
    'The connection could not be completed. Start again, and ask the workspace owner if it keeps failing.',
}
/** [[CHN211]] D6: the sentences of a connector's callback, which name no provider; equal to `@vibase/api`'s `CONNECTOR_CONNECT_ERROR_TEXT` (a node test compares codes and sentences). */
export const CONNECTOR_CONNECT_ERROR_TEXT: Record<string, string> = {
  state_invalid: CONNECT_ERROR_TEXT.state_invalid!,
  consent_denied: 'The connection was cancelled at the provider. Nothing was connected.',
  not_a_member: CONNECT_ERROR_TEXT.not_a_member!,
  session_mismatch: CONNECT_ERROR_TEXT.session_mismatch!,
  exchange_failed: 'The provider did not complete the connection. Start again.',
  temporarily_unavailable: CONNECT_ERROR_TEXT.temporarily_unavailable!,
  purge_in_progress: CONNECT_ERROR_TEXT.purge_in_progress!,
  capture_owned: CONNECT_ERROR_TEXT.capture_owned!,
  connector_failed: CONNECT_ERROR_TEXT.connector_failed!,
}
const UNKNOWN_ERROR = 'The mailbox was not connected.'

/** `connector`: the return of a connector's callback ([[CHN211]] D6), whose sentences name no provider. */
export type ConnectReturn =
  | { kind: 'connected'; connectionId: string }
  | { kind: 'error'; code: string; connector?: true }

/**
 * Reads `error` (it wins) or `connection_id` from a query string, or a connector callback's `status` and `code` ([[CHN211]] D6: `status=connected&connection_id=…`, `status=error&code=…`), and returns it with the query minus all of them,
 * other parameters kept in order (`''` when none are left, else `?…`).
 */
export function takeConnectReturn(search: string): { ret: ConnectReturn | null; search: string } {
  const params = new URLSearchParams(search)
  const error = params.get('error')
  const connectionId = params.get('connection_id')
  const status = params.get('status')
  const code = params.get('code')
  if (error === null && connectionId === null && status === null && code === null) return { ret: null, search }
  params.delete('error')
  params.delete('connection_id')
  params.delete('status')
  params.delete('code')
  const rest = params.toString()
  const ret: ConnectReturn | null = error
    ? { kind: 'error', code: error }
    : status === 'error' && code
      ? { kind: 'error', code, connector: true }
      : connectionId
        ? { kind: 'connected', connectionId }
        : null
  return { ret, search: rest ? `?${rest}` : '' }
}

/** What the Alert says. `address` is the connection's address from the loaded list; `null` when the id is not listed (or its address could not be read). */
export function describeReturn(
  ret: ConnectReturn,
  address: string | null,
): { variant: 'success' | 'error'; text: string } {
  if (ret.kind === 'connected')
    return { variant: 'success', text: address ? `Connected ${address}.` : 'Mailbox connected.' }
  const table = ret.connector ? CONNECTOR_CONNECT_ERROR_TEXT : CONNECT_ERROR_TEXT
  return {
    variant: 'error',
    text: `${(Object.hasOwn(table, ret.code) ? table[ret.code] : undefined) ?? UNKNOWN_ERROR} (${ret.code})`,
  }
}
