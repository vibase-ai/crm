import type { ConnectorHost, ReconcileOutcome, SendInput, SendOutcome } from '@vibase/connector'
import { GraphError, graph as defaultGraph, type Graph } from './graph.js'
import { graphErrorCode, retryAfterSeconds } from './microsoft.js'
import { PREFER_IMMUTABLE } from './read.js'
import { epochMinute, startWorkflow } from './start.js'

// `send` and `reconcile` ([[CHN211]] D21, D22): the draft send. Every call carries `Prefer: IdType="ImmutableId"`, so the id of the draft is the id of the message that lands in Sent Items and is what the rail is given back.
//   - a reply is `POST /me/messages/{id}/createReply` on the anchor (https://learn.microsoft.com/en-us/graph/api/message-createreply), new mail is `POST /me/messages` (https://learn.microsoft.com/en-us/graph/api/user-post-messages);
//   - one `PATCH /me/messages/{id}` (https://learn.microsoft.com/en-us/graph/api/message-update) sets the authorised subject, text body and the three recipient lists, which replace createReply's defaults, and the `client_ref` as a single-value
//     extended property created in the update (https://learn.microsoft.com/en-us/graph/api/singlevaluelegacyextendedproperty-post-singlevalueextendedproperties);
//   - `POST /me/messages/{id}/send` (https://learn.microsoft.com/en-us/graph/api/message-send) answers `202` and saves the message in Sent Items; the sent copy is captured by the sync the send starts.
// `reconcile` reads that property back with `$filter=singleValueExtendedProperties/Any(ep: ep/id eq '<id>' and ep/value eq '<value>')`, which applies to every message of the mailbox
// (https://learn.microsoft.com/en-us/graph/api/singlevaluelegacyextendedproperty-get). Every body is a string: `graph.request` retries a `401` once with the same init.

/** The named string property that holds a send's `client_ref`: the namespace GUID is Vibase's own (an arbitrary GUID is the documented form for a custom property), the name is the property's. */
export const CLIENT_REF_PROPERTY = 'String {9d2f6f0b-3c1a-4b57-8e4d-7a1c5e0f2b86} Name vibase_client_ref'

export interface SendDeps {
  graph?: Graph
  now?: () => number
}

type Stage = 'create' | 'reply' | 'patch' | 'send'
const JSON_HEADERS = { prefer: PREFER_IMMUTABLE, 'content-type': 'application/json' }
const PREFER_ONLY = { prefer: PREFER_IMMUTABLE }
const enc = encodeURIComponent
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const recipients = (addresses: readonly string[]) => addresses.map((address) => ({ emailAddress: { address } }))
/** Graph's error code as a word, or nothing: a code is never allowed to carry text of the message. */
const safe = (code: string | undefined): string | undefined =>
  code !== undefined && /^[\w.-]{1,80}$/.test(code) ? code : undefined

/** What a refusal at `stage` means for the send (decisions 1133.8 to 1133.10): nothing reached the recipient unless `stage` is `send` and the status is 5xx or 408. Messages name a status and Graph's code, never a token, the body or an address. */
async function refusal(res: Response, stage: Stage): Promise<SendOutcome> {
  const status = res.status
  if (status === 429 || status === 503) {
    const seconds = retryAfterSeconds(res)
    return {
      kind: 'not_sent',
      code: 'retryable',
      ...(seconds === null ? {} : { retryAfterMs: seconds * 1000 }),
      message: `Graph answered ${status}`,
    }
  }
  if (status === 401) return { kind: 'not_sent', code: 'reauth_required', message: 'Graph refused the token' }
  // [[CHN1163]] D30: Microsoft refusing the `from` is the address's fault, not the grant's: where it answers it (the PATCH or the send, 403 or 400) is unverified, so it is read before any status.
  const named = safe(await graphErrorCode(res))
  if (named === 'ErrorSendAsDenied')
    return {
      kind: 'not_sent',
      code: 'provider_rejected',
      message: `Graph refused the send (${status}): send_as_denied (the connection's address is not a mailbox the account may send as)`,
    }
  if (status === 403) return { kind: 'not_sent', code: 'permission_missing', message: 'Graph answered 403' }
  if (status === 404 && stage === 'reply')
    return { kind: 'not_sent', code: 'anchor_missing', message: 'the message to reply to is gone' }
  if (status >= 500 || status === 408) {
    if (stage === 'send') return { kind: 'unknown', message: `Graph answered ${status} to the send` }
    return { kind: 'not_sent', code: 'retryable', message: `Graph answered ${status}` }
  }
  const code = named
  return {
    kind: 'not_sent',
    code: 'provider_rejected',
    message: `Graph refused the send (${status})${code === undefined ? '' : `: ${code}`}`,
  }
}

/** A request that threw: the helper's verdicts (a dead grant, a revoked consent, a token endpoint that is down), or the network. A network failure on `send` itself may have followed the send. */
function thrown(err: unknown, stage: Stage): SendOutcome {
  if (err instanceof GraphError) {
    if (err.code === 'microsoft_grant_invalid')
      return { kind: 'not_sent', code: 'reauth_required', message: 'the Microsoft grant is no longer valid' }
    if (err.code === 'microsoft_consent_revoked')
      return { kind: 'not_sent', code: 'permission_missing', message: 'the mail permission was revoked' }
    return { kind: 'not_sent', code: 'retryable', message: 'Microsoft could not be reached to sign in' }
  }
  if (stage === 'send') return { kind: 'unknown', message: 'Graph did not answer the send' }
  return { kind: 'not_sent', code: 'retryable', message: 'Graph did not answer' }
}

class Stop extends Error {
  constructor(readonly outcome: SendOutcome) {
    super('send stopped')
  }
}

export async function send(input: SendInput, host: ConnectorHost, deps: SendDeps = {}): Promise<SendOutcome> {
  const g = deps.graph ?? defaultGraph
  const now = deps.now ?? Date.now
  const { post } = input
  const connectionId = input.connection_id
  const call = async (stage: Stage, path: string, init: RequestInit): Promise<Response> => {
    let res: Response
    try {
      res = await g.request(host, connectionId, path, init)
    } catch (err) {
      throw new Stop(thrown(err, stage))
    }
    if (!res.ok) throw new Stop(await refusal(res, stage))
    return res
  }
  let draft: string | null = null
  let outcome: SendOutcome
  try {
    const anchor = post.provider_anchor_id
    const created =
      anchor === null || anchor === ''
        ? await call('create', '/me/messages', { method: 'POST', headers: JSON_HEADERS, body: '{}' })
        : await call('reply', `/me/messages/${enc(anchor)}/createReply`, { method: 'POST', headers: PREFER_ONLY })
    const made: unknown = await created.json().catch(() => null)
    if (!isRecord(made) || typeof made.id !== 'string' || made.id === '')
      throw new Stop({ kind: 'not_sent', code: 'provider_rejected', message: 'Graph created no draft' })
    draft = made.id
    await call('patch', `/me/messages/${enc(draft)}`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        // [[CHN1163]] D30: the authorised mailbox, a recipient (https://learn.microsoft.com/en-us/graph/api/message-update); without it Microsoft chose a sender per send.
        from: { emailAddress: { address: post.from } },
        subject: post.subject,
        body: { contentType: 'text', content: post.text },
        toRecipients: recipients(post.to),
        ccRecipients: recipients(post.cc),
        bccRecipients: recipients(post.bcc),
        singleValueExtendedProperties: [{ id: CLIENT_REF_PROPERTY, value: input.client_ref }],
      }),
    })
    await call('send', `/me/messages/${enc(draft)}/send`, { method: 'POST', headers: PREFER_ONLY })
    outcome = { kind: 'sent', result: { provider_message_id: draft } }
  } catch (err) {
    if (!(err instanceof Stop)) throw err
    outcome = err.outcome
  }
  if (outcome.kind === 'sent') {
    // The sent copy lands by capture from Sent Items; a refused start is one log line and never undoes the send.
    await startWorkflow(host, 'sync', connectionId, `${connectionId}-${epochMinute(now())}`)
  } else if (outcome.kind === 'not_sent' && draft !== null) {
    await discard(g, host, connectionId, draft)
  }
  return outcome
}

/** Deletes a draft that was not sent. A failure is not the send's outcome: the draft is harmless and stays in the owner's Drafts. */
async function discard(g: Graph, host: ConnectorHost, connectionId: string, id: string): Promise<boolean> {
  try {
    const res = await g.request(host, connectionId, `/me/messages/${enc(id)}`, {
      method: 'DELETE',
      headers: PREFER_ONLY,
    })
    return res.status === 204 || res.status === 404
  } catch {
    return false
  }
}

const quoted = (v: string): string => v.replace(/'/g, "''")

export async function reconcile(input: SendInput, host: ConnectorHost, deps: SendDeps = {}): Promise<ReconcileOutcome> {
  const g = deps.graph ?? defaultGraph
  const connectionId = input.connection_id
  const filter = `singleValueExtendedProperties/Any(ep: ep/id eq '${CLIENT_REF_PROPERTY}' and ep/value eq '${quoted(input.client_ref)}')`
  try {
    const res = await g.request(host, connectionId, `/me/messages?$filter=${enc(filter)}&$select=id,isDraft&$top=10`, {
      headers: PREFER_ONLY,
    })
    if (!res.ok) return { kind: 'unknown' }
    const body: unknown = await res.json()
    const found = isRecord(body) && Array.isArray(body.value) ? body.value.filter(isRecord) : []
    const sent = found.find((m) => m.isDraft === false && typeof m.id === 'string')
    if (sent !== undefined) return { kind: 'found', result: { provider_message_id: sent.id as string } }
    const drafts = found.filter((m) => m.isDraft === true && typeof m.id === 'string')
    // Nothing found proves nothing (the mail may have left and been moved, or the filter lagged): a person checks.
    if (drafts.length === 0) return { kind: 'unknown' }
    // A draft is proof the mail did not leave, once it is gone and cannot be sent late.
    for (const d of drafts) if (!(await discard(g, host, connectionId, d.id as string))) return { kind: 'unknown' }
    return { kind: 'not_found' }
  } catch {
    return { kind: 'unknown' }
  }
}
