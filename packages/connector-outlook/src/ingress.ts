// The provider `microsoft`'s ingress ([[CHN211]] D18, D9, [[CHN1132]]): `/connectors/microsoft/notifications` (and `/lifecycle`), which Graph POSTs to. Nothing here calls Graph or reads a credential: the `clientState` is checked by `handle`, which has
// the connection's credential, and a notification only wakes a sync that reads Graph with our own token.
//   - `?validationToken=` is Graph's handshake: answered `200 text/plain` with the decoded token, within Graph's 10 seconds, routing nothing;
//   - a notification collection (`{ value: [...] }`) becomes one event per item, `{ type, kind: 'mail', connection_id, client_state, subscription_id, lifecycle_event? }`, answered `202` at once (Graph's 3-second budget);
//   - a body that is not a collection, or a request that names no connection, is refused `400` (`invalid_notification`, `connection_missing`).
import type { IngressRefusal, IngressResult, ProviderEvent } from '@vibase/connector'

const refuse = (code: string, message: string): IngressRefusal => ({ refused: { status: 400, code, message } })
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export async function ingress(
  request: Request,
  _settings: Readonly<Record<string, string>>,
): Promise<IngressResult | IngressRefusal> {
  const url = new URL(request.url)
  const token = url.searchParams.get('validationToken')
  if (token !== null && token !== '')
    return { events: [], respond: { status: 200, content_type: 'text/plain', body: token } }
  const connection = url.searchParams.get('connection') ?? ''
  if (connection === '') return refuse('connection_missing', 'the notification URL names no connection')
  let body: unknown
  try {
    body = JSON.parse(await request.text())
  } catch {
    return refuse('invalid_notification', 'the body is not JSON')
  }
  if (!isRecord(body) || !Array.isArray(body.value) || !body.value.every(isRecord))
    return refuse('invalid_notification', 'the body is not a notification collection')
  const events: ProviderEvent[] = body.value.map((n) => {
    const lifecycle = typeof n.lifecycleEvent === 'string' ? n.lifecycleEvent : undefined
    return {
      type: lifecycle === undefined ? 'notification' : 'lifecycle',
      kind: 'mail',
      connection_id: connection,
      client_state: typeof n.clientState === 'string' ? n.clientState : '',
      subscription_id: typeof n.subscriptionId === 'string' ? n.subscriptionId : '',
      ...(lifecycle === undefined ? {} : { lifecycle_event: lifecycle }),
    }
  })
  return { events, respond: { status: 202, content_type: 'text/plain', body: '' } }
}
