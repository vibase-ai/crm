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
}

export function createFakeZernio(options: FakeZernioOptions = {}) {
  const requests: Recorded[] = []
  const original = globalThis.fetch
  let sends = 0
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
