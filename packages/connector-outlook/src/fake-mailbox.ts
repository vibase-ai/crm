// A fake mailbox behind the fake Microsoft (CHN1132): per account, an Inbox and a Sent Items folder with a change log, message delta in pages (`@odata.nextLink` with a `$skiptoken`, `@odata.deltaLink` with a `$deltatoken`), the message, its MIME and
// attachment bytes, and the subscriptions API, all answering the documented shapes of `fixtures.ts`. Not part of the shipped package. Faults are queued per request pattern and consumed one answer per matching request.
import {
  graphAttachments,
  graphMessage,
  messageSize,
  subscriptionBody,
  MESSAGE_SIZE_PROPERTY,
  type FakeAddress,
  type FakeMessage,
  type FakeFileAttachment,
  type FakeSubscription,
} from './fixtures.js'
import { graphError } from './fixtures.js'
import type { FakeAccount, FakeMicrosoft } from './fake-microsoft.js'

/** The properties of the base `attachment` resource: https://learn.microsoft.com/en-us/graph/api/resources/attachment */
const BASE_ATTACHMENT_FIELDS = ['id', 'name', 'contentType', 'size', 'isInline', 'lastModifiedDateTime']

export type FakeFolder = 'inbox' | 'sentitems' | 'drafts'
interface Entry {
  id: string
  removed?: true
}
interface Mailbox {
  log: Record<FakeFolder, Entry[]>
  messages: Map<string, { folder: FakeFolder; message: FakeMessage }>
  subscriptions: FakeSubscription[]
}
export interface FakeAnswer {
  status: number
  code?: string
  headers?: Record<string, string>
  /** The request never gets an answer (a timeout or a dropped connection): the fetch rejects. */
  network?: true
  /** The request takes effect (a send really sends) and the answer is lost to the error: what a `5xx` on `send` may hide. */
  applied?: true
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/** Graph's mail maximum for a subscription (the documentation's table): 10,080 minutes. */
export const MAX_SUBSCRIPTION_MINUTES = 10_080

const readJson = async (req: Request): Promise<Record<string, unknown> | string> => {
  try {
    const parsed: unknown = await req.json()
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
  } catch {
    // below
  }
  return 'The request body is not a JSON object.'
}
/** A property id compared the way Exchange does: the type and the GUID case-insensitive, the `Name` case-sensitive (https://learn.microsoft.com/en-us/graph/api/singlevaluelegacyextendedproperty-get). */
const canonicalPropertyId = (id: string): string => {
  const m = /^(\S+) (\{[0-9a-fA-F-]+\}) (Name|Id) (.+)$/.exec(id)
  return m ? `${m[1]!.toLowerCase()} ${m[2]!.toLowerCase()} ${m[3]} ${m[4]}` : id
}
const MESSAGE_WRITABLE = [
  'from',
  'subject',
  'body',
  'toRecipients',
  'ccRecipients',
  'bccRecipients',
  'singleValueExtendedProperties',
]
const toAddresses = (v: unknown): FakeAddress[] | undefined =>
  Array.isArray(v)
    ? v.flatMap((r) => {
        const e = (r as { emailAddress?: { address?: unknown; name?: unknown } } | null)?.emailAddress
        return typeof e?.address === 'string'
          ? [{ address: e.address, ...(typeof e.name === 'string' && e.name !== '' ? { name: e.name } : {}) }]
          : []
      })
    : undefined
/** Applies the writable properties of a create or a PATCH body to a draft; the message type has no other (a `client_ref` property is refused as an unknown one). Answers the refusal's text, or undefined. */
function applyDraftFields(m: FakeMessage, body: Record<string, unknown>): string | undefined {
  const unknown = Object.keys(body).find((k) => !MESSAGE_WRITABLE.includes(k))
  if (unknown !== undefined) return `Could not find a property named '${unknown}' on type 'microsoft.graph.message'.`
  // `from` is a recipient (https://learn.microsoft.com/en-us/graph/api/resources/message): { emailAddress: { address, name? } }; a bare string or an unwrapped address is refused as Graph does.
  if ('from' in body) {
    const from = toAddresses([body.from])
    if (from === undefined || from.length !== 1)
      return "Property from has a value of an invalid type: expected a 'microsoft.graph.recipient' ({ emailAddress: { address } })."
    m.from = from[0]!
  }
  if (typeof body.subject === 'string') m.subject = body.subject
  const b = body.body as { contentType?: unknown; content?: unknown } | undefined
  if (b && typeof b.content === 'string')
    m.body = { contentType: String(b.contentType).toLowerCase() === 'html' ? 'html' : 'text', content: b.content }
  const to = toAddresses(body.toRecipients)
  if (to) m.to = to
  const cc = toAddresses(body.ccRecipients)
  if (cc) m.cc = cc
  const bcc = toAddresses(body.bccRecipients)
  if (bcc) m.bcc = bcc
  if (Array.isArray(body.singleValueExtendedProperties))
    for (const p of body.singleValueExtendedProperties as Array<{ id?: unknown; value?: unknown }>)
      if (typeof p.id === 'string' && typeof p.value === 'string') m.props = { ...m.props, [p.id]: p.value }
  return undefined
}
/** A message as the create, update and list answers show it (the response does not include extended properties, per the documentation). */
const draftBody = (m: FakeMessage): Record<string, unknown> => {
  const { singleValueExtendedProperties: _hidden, ...rest } = graphMessage(m, false)
  return rest
}

export function createFakeMailbox(ms: FakeMicrosoft, options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now
  const boxes = new Map<string, Mailbox>()
  const box = (accountId: string): Mailbox => {
    let b = boxes.get(accountId)
    if (!b) {
      b = { log: { inbox: [], sentitems: [], drafts: [] }, messages: new Map(), subscriptions: [] }
      boxes.set(accountId, b)
    }
    return b
  }
  const failures: Array<{ pattern: RegExp; answers: FakeAnswer[] }> = []
  let n = 0
  const mail = {
    /** Milliseconds each message-level request is held, so overlapping requests show in `maxInFlight`. */
    holdMs: 0,
    /** A page size Graph uses whatever `odata.maxpagesize` asks (it is a hint). */
    pageSize: null as number | null,
    inFlight: 0,
    maxInFlight: 0,
    /** Called when a request for a message's bytes (its MIME, or an attachment's) starts: the connector holds bytes from then until its capture. */
    onRead: undefined as ((id: string, size: number) => void) | undefined,
    /** Pages answered by the delta function, as `[folder, "first" | "next" | "delta"]`. */
    deltaCalls: [] as Array<[FakeFolder, 'first' | 'next' | 'delta']>,
    add(accountId: string, folder: FakeFolder, message: FakeMessage): void {
      const b = box(accountId)
      b.messages.set(message.id, { folder, message })
      b.log[folder].push({ id: message.id })
    },
    remove(accountId: string, id: string): void {
      const b = box(accountId)
      const held = b.messages.get(id)
      if (!held) return
      b.messages.delete(id)
      b.log[held.folder].push({ id, removed: true })
    },
    /** A message that the delta lists but a later fetch no longer finds (deleted in between). */
    vanish(accountId: string, id: string): void {
      box(accountId).messages.delete(id)
    },
    /** A message wherever it is (a folder, or the drafts), or undefined. */
    find: (accountId: string, id: string): { folder: FakeFolder; message: FakeMessage } | undefined =>
      box(accountId).messages.get(id),
    /** Every message the mailbox holds now. */
    all: (accountId: string): Array<{ folder: FakeFolder; message: FakeMessage }> => [
      ...box(accountId).messages.values(),
    ],
    subscriptions: (accountId: string): FakeSubscription[] => box(accountId).subscriptions,
    seedSubscription(accountId: string, s: Omit<FakeSubscription, 'id'> & { id?: string }): FakeSubscription {
      const sub = { id: s.id ?? `sub-${++n}`, ...s }
      box(accountId).subscriptions.push(sub)
      return sub
    },
    /** The next requests matching `pattern` (tested against `METHOD /path?query`) are answered with these, one each. */
    fail(pattern: RegExp, ...answers: FakeAnswer[]): void {
      failures.push({ pattern, answers })
    },
    /** What each folder's change log holds, for a test to count against. */
    logLength: (accountId: string, folder: FakeFolder): number => box(accountId).log[folder].length,
  }

  const handle = async (req: Request, url: URL, account: FakeAccount): Promise<Response | undefined> => {
    const path = url.pathname.slice('/v1.0'.length)
    const line = `${req.method} ${path}${url.search}`
    for (const f of failures) {
      if (f.answers.length > 0 && f.pattern.test(line)) {
        const a = f.answers.shift()!
        if (a.applied) await route(req.clone(), url, account)
        if (a.network) throw new TypeError('fetch failed')
        return json(a.status, graphError(a.code ?? 'ServiceNotAvailable'), a.headers)
      }
    }
    return route(req, url, account)
  }

  const route = async (req: Request, url: URL, account: FakeAccount): Promise<Response | undefined> => {
    const path = url.pathname.slice('/v1.0'.length)
    const b = box(account.id)
    const prefer = req.headers.get('prefer') ?? ''
    let m = /^\/me\/mailFolders\/(inbox|sentitems)\/messages\/delta$/.exec(path)
    if (m && req.method === 'GET') return delta(b, m[1] as FakeFolder, url, req)

    const level = async <T>(fn: () => T): Promise<T> => {
      mail.inFlight++
      mail.maxInFlight = Math.max(mail.maxInFlight, mail.inFlight)
      try {
        if (mail.holdMs > 0) await new Promise((r) => setTimeout(r, mail.holdMs))
        return fn()
      } finally {
        mail.inFlight--
      }
    }
    const notFound = () =>
      json(404, graphError('ErrorItemNotFound', 'The specified object was not found in the store.'))

    m = /^\/me\/messages\/([^/]+)\/attachments$/.exec(path)
    if (m && req.method === 'GET')
      return level(() => {
        const held = b.messages.get(decodeURIComponent(m![1]!))
        if (!held) return notFound()
        const select = url.searchParams.get('$select')
        // The list returns the base `attachment` type: `contentId` is a fileAttachment property, and selecting it is a 400 (a request that wedges every message with attachments).
        const bad = (select ?? '').split(',').filter((f) => f !== '' && !BASE_ATTACHMENT_FIELDS.includes(f))
        if (bad.length > 0)
          return json(
            400,
            graphError(
              'RequestBroker--ParseUri',
              `Could not find a property named '${bad[0]}' on type 'microsoft.graph.attachment'.`,
            ),
          )
        return json(200, { value: graphAttachments(held.message, select === null ? undefined : select.split(',')) })
      })
    m = /^\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path)
    if (m && req.method === 'GET')
      return level(() => {
        const held = b.messages.get(decodeURIComponent(m![1]!))
        if (!held) return notFound()
        const wanted = graphAttachments(held.message).find((x) => x.id === decodeURIComponent(m![2]!))
        if (!wanted) return notFound()
        const select = url.searchParams.get('$select')
        // The base `attachment` type has no `contentId`: selecting it without the `fileAttachment` cast is a 400, as on the list.
        const bad = (select ?? '').split(',').filter((f) => f !== '' && !BASE_ATTACHMENT_FIELDS.includes(f))
        if (bad.length > 0)
          return json(
            400,
            graphError(
              'RequestBroker--ParseUri',
              `Could not find a property named '${bad[0]}' on type 'microsoft.graph.attachment'.`,
            ),
          )
        return json(
          200,
          select === null ? wanted : graphAttachments(held.message, select.split(',')).find((x) => x.id === wanted.id),
        )
      })
    m = /^\/me\/messages\/([^/]+)\/attachments\/([^/]+)\/\$value$/.exec(path)
    if (m && req.method === 'GET')
      return level(() => {
        const held = b.messages.get(decodeURIComponent(m![1]!))
        if (held) mail.onRead?.(held.message.id, messageSize(held.message))
        const a = held?.message.attachments?.find((x) => x.id === decodeURIComponent(m![2]!))
        if (!a || (a as FakeFileAttachment).bytes === undefined) return notFound()
        return new Response((a as FakeFileAttachment).bytes as BufferSource, {
          headers: { 'content-type': (a as FakeFileAttachment).contentType },
        })
      })
    m = /^\/me\/messages\/([^/]+)\/\$value$/.exec(path)
    if (m && req.method === 'GET')
      return level(() => {
        const held = b.messages.get(decodeURIComponent(m![1]!))
        if (!held) return notFound()
        mail.onRead?.(held.message.id, messageSize(held.message))
        return new Response(held.message.mime ?? `Subject: ${held.message.subject ?? ''}\r\n\r\n`, {
          headers: { 'content-type': 'message/rfc822' },
        })
      })
    m = /^\/me\/messages\/([^/]+)$/.exec(path)
    if (m && req.method === 'GET')
      return level(() => {
        const held = b.messages.get(decodeURIComponent(m![1]!))
        if (!held) return notFound()
        const expand = url.searchParams.get('$expand') ?? ''
        return json(
          200,
          graphMessage(held.message, {
            attachments: /(^|,)attachments/.test(expand),
            size: expand.includes(MESSAGE_SIZE_PROPERTY),
          }),
        )
      })

    // CHN1133: drafts, replies, sending, deleting and the filter on an extended property (the documented forms of `fixtures.ts`).
    const immutable = /IdType="ImmutableId"/i.test(prefer)
    const newId = (): string => `${immutable ? 'AAMkImm' : 'mutable'}-${++n}`
    const draftOf = (id: string) => {
      const held = b.messages.get(id)
      return held?.message.isDraft ? held : undefined
    }
    if (path === '/me/messages' && req.method === 'POST') {
      const body = await readJson(req)
      if (typeof body === 'string') return json(400, graphError('ErrorInvalidRequest', body))
      const id = newId()
      const draft: FakeMessage = {
        id,
        conversationId: `conv-draft-${id}`,
        internetMessageId: null,
        subject: null,
        receivedDateTime: new Date(now()).toISOString(),
        sentDateTime: new Date(now()).toISOString(),
        from: null,
        isDraft: true,
      }
      const refused = applyDraftFields(draft, body)
      if (refused) return json(400, graphError('RequestBroker--ParseUri', refused))
      b.messages.set(id, { folder: 'drafts', message: draft })
      b.log.drafts.push({ id })
      return json(201, draftBody(draft))
    }
    m = /^\/me\/messages\/([^/]+)\/createReply$/.exec(path)
    if (m && req.method === 'POST') {
      const original = b.messages.get(decodeURIComponent(m[1]!))
      if (!original) return notFound()
      const id = newId()
      const o = original.message
      const draft: FakeMessage = {
        id,
        conversationId: o.conversationId,
        internetMessageId: null,
        subject: `RE: ${o.subject ?? ''}`,
        receivedDateTime: new Date(now()).toISOString(),
        sentDateTime: new Date(now()).toISOString(),
        from: null,
        // createReply addresses the sender (or replyTo), and quotes the original in an HTML body.
        to: o.from ? [o.from] : [],
        cc: [],
        bcc: [],
        body: { contentType: 'html', content: `<html><body><br>quoted: ${o.body?.content ?? ''}</body></html>` },
        isDraft: true,
      }
      b.messages.set(id, { folder: 'drafts', message: draft })
      b.log.drafts.push({ id })
      return json(201, draftBody(draft))
    }
    m = /^\/me\/messages\/([^/]+)$/.exec(path)
    if (m && req.method === 'PATCH') {
      const id = decodeURIComponent(m[1]!)
      const held = b.messages.get(id)
      if (!held) return notFound()
      const body = await readJson(req)
      if (typeof body === 'string') return json(400, graphError('ErrorInvalidRequest', body))
      // subject, body and the recipients are updatable only while `isDraft` (the documentation's table).
      const draftOnly = ['subject', 'body', 'toRecipients', 'ccRecipients', 'bccRecipients']
      if (!held.message.isDraft && Object.keys(body).some((k) => draftOnly.includes(k)))
        return json(400, graphError('ErrorInvalidRequest', 'The property can only be updated on a draft message.'))
      const refused = applyDraftFields(held.message, body)
      if (refused) return json(400, graphError('RequestBroker--ParseUri', refused))
      return json(200, draftBody(held.message))
    }
    if (m && req.method === 'DELETE') {
      const id = decodeURIComponent(m[1]!)
      const held = b.messages.get(id)
      if (!held) return notFound()
      mail.remove(account.id, id)
      return new Response(null, { status: 204 })
    }
    m = /^\/me\/messages\/([^/]+)\/send$/.exec(path)
    if (m && req.method === 'POST') {
      const id = decodeURIComponent(m[1]!)
      const held = draftOf(id)
      if (!held) return notFound()
      const d = held.message
      if ((d.to?.length ?? 0) + (d.cc?.length ?? 0) + (d.bcc?.length ?? 0) === 0)
        return json(400, graphError('ErrorInvalidRecipients', 'At least one recipient is not valid.'))
      // The message moves to Sent Items. A mutable id changes with the move; an immutable one does not (https://learn.microsoft.com/en-us/graph/outlook-immutable-id).
      b.messages.delete(id)
      b.log.drafts.push({ id, removed: true })
      const moved = id.startsWith('mutable-') ? `mutable-${++n}` : id
      const at = new Date(now()).toISOString()
      const sent: FakeMessage = {
        ...d,
        id: moved,
        isDraft: false,
        // A draft's own `from` stays (CHN1163); without one Microsoft picks the mailbox's default sender.
        from: d.from ?? { name: account.displayName ?? '', address: account.mail ?? account.userPrincipalName },
        internetMessageId: `<sent-${n}@fake.test>`,
        sentDateTime: at,
        receivedDateTime: at,
      }
      mail.add(account.id, 'sentitems', sent)
      return new Response(null, { status: 202 })
    }
    if (path === '/me/messages' && req.method === 'GET') {
      const filter = url.searchParams.get('$filter') ?? ''
      const f =
        /^singleValueExtendedProperties\/Any\(ep: ep\/id eq '([^']+)' and ep\/value eq '((?:[^']|'')*)'\)$/.exec(filter)
      if (!f) return json(400, graphError('ErrorInvalidProperty', 'The filter is not valid.'))
      const wantId = canonicalPropertyId(f[1]!)
      const wantValue = f[2]!.replace(/''/g, "'").toLowerCase()
      const select = url.searchParams.get('$select')?.split(',')
      const hits = [...b.messages.values()]
        .filter(({ message }) =>
          Object.entries(message.props ?? {}).some(
            ([k, v]) => canonicalPropertyId(k) === wantId && v.toLowerCase() === wantValue,
          ),
        )
        .map(({ message }) => {
          const full = draftBody(message)
          return select
            ? Object.fromEntries(Object.entries(full).filter(([k]) => k === 'id' || select.includes(k)))
            : full
        })
      return json(200, { value: hits })
    }

    if (path === '/subscriptions' && req.method === 'GET')
      return json(200, { value: b.subscriptions.map(subscriptionBody) })
    if (path === '/subscriptions' && req.method === 'POST') {
      const body = (await req.json()) as Partial<FakeSubscription>
      const expires = Date.parse(body.expirationDateTime ?? '')
      if (
        typeof body.resource !== 'string' ||
        typeof body.notificationUrl !== 'string' ||
        typeof body.changeType !== 'string' ||
        Number.isNaN(expires)
      )
        return json(400, graphError('ValidationError', 'The subscription request is not valid.'))
      if (expires - now() > MAX_SUBSCRIPTION_MINUTES * 60_000)
        return json(
          400,
          graphError('ValidationError', 'Subscription expiration can only be 10080 minutes in the future.'),
        )
      const same = (r: string) => r.replace(/^\//, '').toLowerCase()
      if (b.subscriptions.some((s) => same(s.resource) === same(body.resource!) && s.changeType === body.changeType))
        return json(409, graphError('ExtensionError', 'Subscription Id already exists for the requested combination'))
      const sub: FakeSubscription = {
        id: `sub-${++n}`,
        resource: body.resource,
        changeType: body.changeType,
        notificationUrl: body.notificationUrl,
        ...(body.lifecycleNotificationUrl ? { lifecycleNotificationUrl: body.lifecycleNotificationUrl } : {}),
        ...(body.clientState ? { clientState: body.clientState } : {}),
        expirationDateTime: new Date(expires).toISOString(),
      }
      b.subscriptions.push(sub)
      return json(201, subscriptionBody(sub))
    }
    m = /^\/subscriptions\/([^/]+)$/.exec(path)
    if (m && req.method === 'PATCH') {
      const sub = b.subscriptions.find((s) => s.id === decodeURIComponent(m![1]!))
      if (!sub) return notFound()
      const body = (await req.json()) as { expirationDateTime?: string }
      const expires = Date.parse(body.expirationDateTime ?? '')
      if (Number.isNaN(expires) || expires - now() > MAX_SUBSCRIPTION_MINUTES * 60_000)
        return json(
          400,
          graphError('ValidationError', 'Subscription expiration can only be 10080 minutes in the future.'),
        )
      sub.expirationDateTime = new Date(expires).toISOString()
      return json(200, subscriptionBody(sub))
    }
    if (m && req.method === 'DELETE') {
      const i = b.subscriptions.findIndex((s) => s.id === decodeURIComponent(m![1]!))
      if (i < 0) return notFound()
      b.subscriptions.splice(i, 1)
      return new Response(null, { status: 204 })
    }
    return undefined
  }

  function delta(b: Mailbox, folder: FakeFolder, url: URL, req: Request): Response {
    const size = mail.pageSize ?? Number(/odata\.maxpagesize=(\d+)/.exec(req.headers.get('prefer') ?? '')?.[1] ?? 10)
    const log = b.log[folder]
    const skip = url.searchParams.get('$skiptoken')
    const deltaToken = url.searchParams.get('$deltatoken')
    let base = 0
    let end = log.length
    let offset = 0
    let filter = url.searchParams.get('$filter') ?? ''
    let kind: 'first' | 'next' | 'delta' = 'first'
    if (skip !== null) {
      const parts = skip.split('~')
      base = Number(parts[0])
      end = Number(parts[1])
      offset = Number(parts[2])
      filter = decodeURIComponent(parts.slice(3).join('~'))
      kind = 'next'
    } else if (deltaToken !== null) {
      if (!/^\d+$/.test(deltaToken) || Number(deltaToken) > log.length)
        return json(410, graphError('syncStateNotFound', 'The sync state generation is not found.'))
      base = Number(deltaToken)
      kind = 'delta'
    }
    mail.deltaCalls.push([folder, kind])
    const since = /receivedDateTime (?:ge|gt) (\S+)/.exec(filter)?.[1]
    const entries = log.slice(base, end).filter((e) => {
      if (e.removed || since === undefined) return true
      const held = b.messages.get(e.id)
      return held === undefined || Date.parse(held.message.receivedDateTime) >= Date.parse(since)
    })
    const page = entries.slice(offset, offset + size)
    const value = page.map((e) => (e.removed ? { id: e.id, '@removed': { reason: 'deleted' } } : { id: e.id }))
    const root = `https://graph.microsoft.com/v1.0/me/mailFolders/${folder}/messages/delta`
    if (offset + size < entries.length)
      return json(200, {
        '@odata.context': `https://graph.microsoft.com/v1.0/$metadata#Collection(message)`,
        '@odata.nextLink': `${root}?$skiptoken=${base}~${end}~${offset + size}~${encodeURIComponent(filter)}`,
        value,
      })
    return json(200, {
      '@odata.context': `https://graph.microsoft.com/v1.0/$metadata#Collection(message)`,
      '@odata.deltaLink': `${root}?$deltatoken=${end}`,
      value,
    })
  }

  ms.graphRequestHandler = handle
  return mail
}
export type FakeMailbox = ReturnType<typeof createFakeMailbox>
