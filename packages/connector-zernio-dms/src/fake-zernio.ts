// A fake Zernio for the connector's suites (CHN1134): the endpoints the connector calls, recorded, with the answers of Zernio's v2 OpenAPI shapes and invented numbers and text. It stands behind `fetch`: `install()` replaces the global one and
// `restore()` puts it back. Not part of the shipped package (nothing imports it from `index.ts`).

export interface Recorded {
  method: string
  url: string
  authorization: string | null
  idempotencyKey: string | null
  json: unknown
}

export interface FakeZernioOptions {
  /** The accounts `GET /v2/accounts` lists, by page (one page when a flat list). */
  accounts?: readonly unknown[][]
  /** What `POST /v2/messages` answers, once per call; the last one repeats. A function throws or answers as it likes. */
  sends?: ReadonlyArray<{ status: number; body?: unknown; headers?: Record<string, string> } | 'network'>
  /** The messages `GET /v2/conversations/<id>/messages` answers, by conversation id. */
  conversations?: Record<string, readonly unknown[]>
  /** Status of the list call (default 200). */
  listStatus?: number
  /** Attachment bodies by URL (absolute, or the path of a Zernio-relative one), as `[status, bytes, content-type]`. */
  media?: Record<string, [number, string, string] | [number, string, string, number]>
  /** `GET /v2/accounts` answers this status instead of the list. */
  accountsStatus?: number
  /** CHN1126: a conversation's whole history, paged as Zernio pages it (`limit`, `cursor`, `sort` sent-asc/sent-desc), by conversation id; wins over `conversations` for its ids. */
  history?: Record<string, readonly unknown[]>
  /** CHN1126: `GET /v2/conversations` lists these (a conversation's `updatedAt` is its change instant), paged by `limit` and `cursor`, narrowed by `updatedSince` (oldest change first) and `accountId`. */
  conversationList?: readonly Record<string, unknown>[]
  /** CHN1126: what `GET /v2/accounts/<id>` answers (default: a connected, active account). */
  account?: { status: number; body?: unknown }
  /** CHN1126: asked before any route, with the call's `n`th occurrence of its path; an answer replaces the route's. For a `429` or `401` at the k-th call. */
  intercept?: (call: {
    method: string
    path: string
    query: URLSearchParams
    nth: number
  }) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined
}

export function createFakeZernio(options: FakeZernioOptions = {}) {
  const requests: Recorded[] = []
  const original = globalThis.fetch
  let sends = 0
  const seen = new Map<string, number>()
  const respond = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    })

  const handler = async (input: URL | string | Request, init?: RequestInit): Promise<Response> => {
    // A Request of another realm (Miniflare's) is not `instanceof` this one's: it is told by its `url`.
    const request = typeof input === 'object' && 'url' in input ? input : null
    const url = new URL(request !== null ? request.url : String(input))
    const headers = new Headers(init?.headers ?? request?.headers)
    const method = init?.method ?? request?.method ?? 'GET'
    const raw =
      typeof init?.body === 'string' ? init.body : request !== null && method !== 'GET' ? await request.text() : ''
    let json: unknown
    if (raw !== '')
      try {
        json = JSON.parse(raw)
      } catch {
        json = raw
      }
    requests.push({
      method,
      url: url.toString(),
      authorization: headers.get('authorization'),
      idempotencyKey: headers.get('idempotency-key'),
      json,
    })
    if (url.hostname === 'api.zernio.com' && url.pathname.startsWith('/v2/')) {
      const path = url.pathname.slice('/v2'.length)
      const nth = (seen.get(`${method} ${path}`) ?? 0) + 1
      seen.set(`${method} ${path}`, nth)
      const forced = options.intercept?.({ method, path, query: url.searchParams, nth })
      if (forced !== undefined) return respond(forced.status, forced.body, forced.headers)
      if (path === '/conversations' && method === 'GET' && options.conversationList !== undefined) {
        const q = url.searchParams
        const since = q.get('updatedSince')
        const rows = options.conversationList
          .filter((c) => q.get('accountId') === null || c.accountId === q.get('accountId'))
          .filter((c) => since === null || Date.parse(String(c.updatedAt)) >= Date.parse(since))
          .sort((a, b) => Date.parse(String(a.updatedAt)) - Date.parse(String(b.updatedAt)))
        const limit = Number(q.get('limit') ?? 50)
        const from = Number(q.get('cursor')?.replace('c', '') ?? 0)
        const more = from + limit < rows.length
        return respond(200, {
          data: rows.slice(from, from + limit),
          pagination: { nextCursor: more ? `c${from + limit}` : null, hasMore: more },
          meta: { accountsQueried: 1, accountsFailed: 0, failedAccounts: [] },
        })
      }
      const one = /^\/accounts\/([^/]+)$/.exec(path)
      if (one !== null && method === 'GET') {
        const a = options.account ?? {
          status: 200,
          body: {
            id: decodeURIComponent(one[1]!),
            platform: 'whatsapp',
            status: 'connected',
            isActive: true,
            needsReconnection: false,
          },
        }
        return respond(a.status, a.body ?? { error: { code: 'not_found' } })
      }
      if (path === '/accounts' && method === 'GET') {
        if (options.accountsStatus !== undefined)
          return respond(options.accountsStatus, { error: { code: 'invalid_credentials', message: 'no' } })
        const pages = options.accounts ?? [[]]
        const at = Math.max(0, Number(url.searchParams.get('cursor')?.replace('p', '') ?? 1) - 1)
        const platform = url.searchParams.get('platform')
        const rows = (pages[at] ?? []).filter(
          (a) => platform === null || (a as { platform?: string }).platform === platform,
        )
        return respond(200, {
          data: rows,
          pagination: { nextCursor: at + 1 < pages.length ? `p${at + 2}` : null, hasMore: at + 1 < pages.length },
        })
      }
      if (path === '/messages' && method === 'POST') {
        const list = options.sends ?? [{ status: 200, body: { conversationId: 'c', messageId: 'wamid.SENT' } }]
        const answer = list[Math.min(sends++, list.length - 1)]!
        if (answer === 'network') throw new TypeError('fetch failed')
        return respond(answer.status, answer.body, answer.headers)
      }
      const m = /^\/conversations\/([^/]+)\/messages$/.exec(path)
      const whole = m === null ? undefined : options.history?.[decodeURIComponent(m[1]!)]
      if (whole !== undefined) {
        const q = url.searchParams
        const at = (x: unknown) => Date.parse(String((x as { sentAt?: string }).sentAt))
        const rows = [...whole].sort((a, b) => (q.get('sort') === 'sent-desc' ? at(b) - at(a) : at(a) - at(b)))
        const limit = Number(q.get('limit') ?? 50)
        const from = Number(q.get('cursor')?.replace('m', '') ?? 0)
        const more = from + limit < rows.length
        return respond(200, {
          data: rows.slice(from, from + limit),
          pagination: { nextCursor: more ? `m${from + limit}` : null, hasMore: more },
          sortApplied: q.get('sort') ?? 'sent-asc',
        })
      }
      if (m !== null && method === 'GET') {
        if ((options.listStatus ?? 200) !== 200)
          return respond(options.listStatus!, { error: { code: 'internal_error' } })
        return respond(200, {
          data: options.conversations?.[decodeURIComponent(m[1]!)] ?? [],
          pagination: { nextCursor: null, hasMore: false },
          sortApplied: 'sent-desc',
        })
      }
    }
    const media = options.media?.[url.toString()] ?? options.media?.[url.pathname]
    const delay = (media as [number, string, string, number?] | undefined)?.[3]
    if (delay !== undefined) await new Promise((r) => setTimeout(r, delay))
    if (media !== undefined) return new Response(media[1], { status: media[0], headers: { 'content-type': media[2] } })
    return respond(404, { error: { code: 'not_found', message: 'the fake has no such route' } })
  }

  return {
    requests,
    fetch: handler,
    install: () => {
      globalThis.fetch = handler as typeof fetch
    },
    restore: () => {
      globalThis.fetch = original
    },
    /** Every recorded request's headers and body as one string: what a secret must never be in beyond the one bearer header. */
    sends: () => requests.filter((r) => r.method === 'POST' && r.url.endsWith('/v2/messages')),
  }
}
export type FakeZernio = ReturnType<typeof createFakeZernio>
