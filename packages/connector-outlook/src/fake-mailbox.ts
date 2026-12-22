// A fake mailbox behind the fake Microsoft (CHN1132): per account, an Inbox and a Sent Items folder with a change log, message delta in pages (`@odata.nextLink` with a `$skiptoken`, `@odata.deltaLink` with a `$deltatoken`), the message, its MIME and
// attachment bytes, and the subscriptions API, all answering the documented shapes of `fixtures.ts`. Not part of the shipped package. Faults are queued per request pattern and consumed one answer per matching request.
import {
  graphAttachments,
  graphMessage,
  messageSize,
  subscriptionBody,
  MESSAGE_SIZE_PROPERTY,
  type FakeMessage,
  type FakeFileAttachment,
  type FakeSubscription,
} from './fixtures.js'
import { graphError } from './fixtures.js'
import type { FakeAccount, FakeMicrosoft } from './fake-microsoft.js'

/** The properties of the base `attachment` resource: https://learn.microsoft.com/en-us/graph/api/resources/attachment */
const BASE_ATTACHMENT_FIELDS = ['id', 'name', 'contentType', 'size', 'isInline', 'lastModifiedDateTime']

export type FakeFolder = 'inbox' | 'sentitems'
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
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/** Graph's mail maximum for a subscription (the documentation's table): 10,080 minutes. */
export const MAX_SUBSCRIPTION_MINUTES = 10_080

export function createFakeMailbox(ms: FakeMicrosoft, options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now
  const boxes = new Map<string, Mailbox>()
  const box = (accountId: string): Mailbox => {
    let b = boxes.get(accountId)
    if (!b) {
      b = { log: { inbox: [], sentitems: [] }, messages: new Map(), subscriptions: [] }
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
    const b = box(account.id)
    const line = `${req.method} ${path}${url.search}`
    for (const f of failures) {
      if (f.answers.length > 0 && f.pattern.test(line)) {
        const a = f.answers.shift()!
        return json(a.status, graphError(a.code ?? 'ServiceNotAvailable'), a.headers)
      }
    }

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
