// The walk the backfill and the sweep share (CHN213 D18, D19, CHN1126): the account's WhatsApp conversations, then each one's messages, one step per page. The state is plain data (a list cursor, the conversations of the current page not yet
// walked, the one being walked and its cursor) so an instance that reaches its budget hands it to the next. The backfill walks every conversation oldest message first; the sweep walks the conversations changed since an instant and, newest
// message first, the messages from that instant.
import { ConnectorHostError } from '@vibase/connector'
import { mapMessage } from './map.js'
import { ACCOUNT_NOT_FOUND } from './account.js'
import { markStatus, readZernio } from './read.js'
import type { Loaded, Run } from './run.js'
import { isRecord, type ZernioJson } from './zernio.js'

export interface ConvRef {
  id: string
  participant_id: string | null
  platform_id: string | null
}
export interface WalkState {
  /** The cursor of the next conversation page; null before the first. */
  list_next: string | null
  list_done: boolean
  queue: ConvRef[]
  current: { conv: ConvRef; cursor: string | null } | null
}
export const freshState = (): WalkState => ({ list_next: null, list_done: false, queue: [], current: null })

export interface Totals {
  captured: number
  existing: number
  skipped: Record<string, number>
}

export type WalkMode = { kind: 'backfill' } | { kind: 'sweep'; since: string }
export type WalkEnd = 'done' | 'budget' | 'rejected' | 'inactive' | 'unavailable'

const CAPTURE_BATCH = 25
const PAGE = '100'

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

type ListResult =
  | { kind: 'ok'; convs: ConvRef[]; next: string | null }
  | { kind: 'rate'; seconds: number }
  | { kind: 'rejected' }
type PageResult =
  | { kind: 'ok'; next: string | null; captured: number; existing: number; skipped: Record<string, number> }
  | { kind: 'rate'; seconds: number }
  | { kind: 'rejected' }
  | { kind: 'inactive' }

/** Revalidates a state a previous instance handed over: anything else starts the walk afresh. */
export function stateOf(v: unknown): WalkState | null {
  if (!isRecord(v) || !Array.isArray(v.queue) || typeof v.list_done !== 'boolean') return null
  return v as unknown as WalkState
}

async function listPage(run: Run, conn: Loaded, cursor: string | null, mode: WalkMode): Promise<ListResult> {
  const read = await readZernio(run.host, conn.id, '/conversations', {
    accountId: conn.account_id,
    platform: 'whatsapp',
    limit: PAGE,
    ...(cursor === null ? {} : { cursor }),
    ...(mode.kind === 'sweep' ? { updatedSince: mode.since } : {}),
  })
  // 1126.16: a 404 on the list is the account's 404, handled as the account read's.
  if (read.kind === 'gone') {
    await markStatus(run.host, conn.id, 'reauth_required', ACCOUNT_NOT_FOUND)
    return { kind: 'rejected' }
  }
  if (read.kind !== 'ok') return read
  const rows = Array.isArray(read.body.data) ? read.body.data : []
  const convs = rows.flatMap((c): ConvRef[] => {
    const id = isRecord(c) ? text(c.id) : null
    return id === null || !isRecord(c)
      ? []
      : [{ id, participant_id: text(c.participantId), platform_id: text(c.platformConversationId) }]
  })
  const next = isRecord(read.body.pagination) ? text(read.body.pagination.nextCursor) : null
  return { kind: 'ok', convs, next }
}

async function messagePage(
  run: Run,
  conn: Loaded,
  conv: ConvRef,
  cursor: string | null,
  mode: WalkMode,
): Promise<PageResult> {
  const read = await readZernio(run.host, conn.id, `/conversations/${encodeURIComponent(conv.id)}/messages`, {
    accountId: conn.account_id,
    sort: mode.kind === 'sweep' ? 'sent-desc' : 'sent-asc',
    limit: PAGE,
    ...(cursor === null ? {} : { cursor }),
  })
  // 1126.16: a conversation Zernio no longer has ends there, counted.
  if (read.kind === 'gone')
    return { kind: 'ok', next: null, captured: 0, existing: 0, skipped: { conversation_not_found: 1 } }
  if (read.kind !== 'ok') return read
  let rows = (Array.isArray(read.body.data) ? read.body.data : []).filter((m): m is ZernioJson => isRecord(m))
  let next = isRecord(read.body.pagination) ? text(read.body.pagination.nextCursor) : null
  if (mode.kind === 'sweep') {
    // Newest first: the first message older than the window ends this conversation.
    const cutoff = Date.parse(mode.since)
    const at = (m: ZernioJson) => Date.parse(String(m.sentAt ?? m.createdAt))
    if (rows.some((m) => at(m) < cutoff)) next = null
    rows = rows.filter((m) => !(at(m) < cutoff))
  }
  const skipped: Record<string, number> = {}
  const messages = rows.flatMap((m) => {
    const mapped = mapMessage({
      message: m,
      conversation: {
        id: conv.id,
        ...(conv.participant_id === null ? {} : { participantId: conv.participant_id }),
        ...(conv.platform_id === null ? {} : { platformConversationId: conv.platform_id }),
      },
      ownNumber: conn.address,
    })
    if (mapped.kind === 'message') return [mapped.message]
    skipped[mapped.reason] = (skipped[mapped.reason] ?? 0) + 1
    return []
  })
  let captured = 0
  let existing = 0
  for (let i = 0; i < messages.length; i += CAPTURE_BATCH) {
    try {
      const r = await run.host.capture(conn.id, messages.slice(i, i + CAPTURE_BATCH))
      captured += r.captured
      existing += r.existing
      if (r.skipped > 0) skipped.not_kept = (skipped.not_kept ?? 0) + r.skipped
    } catch (err) {
      // The connection is not active any more (the owner's status, or reauth_required set elsewhere): the page is not lost, the caller waits or ends.
      if (err instanceof ConnectorHostError && err.code === 'connection_not_active') return { kind: 'inactive' }
      throw err
    }
  }
  return { kind: 'ok', next, captured, existing, skipped }
}

/** 1126.17: a page step whose retries are spent (Zernio did not answer, or answered 5xx) is an outage, not the end of the run. */
async function settle<T>(page: () => Promise<T>): Promise<T | 'unavailable'> {
  try {
    return await page()
  } catch {
    return 'unavailable'
  }
}

/** Walks until the end, the budget, or a reason to stop. Mutates `state` and `totals`. A `429` sleeps and repeats the same page. */
export async function walk(run: Run, conn: Loaded, state: WalkState, totals: Totals, mode: WalkMode): Promise<WalkEnd> {
  for (;;) {
    if (state.current === null) {
      const conv = state.queue.shift()
      if (conv !== undefined) {
        state.current = { conv, cursor: null }
        continue
      }
      if (state.list_done) return 'done'
    }
    if (!run.has()) return 'budget'
    if (state.current === null) {
      const cursor = state.list_next
      const r = await settle(() => run.work('list', () => listPage(run, conn, cursor, mode)))
      if (r === 'unavailable') return 'unavailable'
      if (r.kind === 'rate') {
        await run.sleep('rate', r.seconds * 1000)
        continue
      }
      if (r.kind === 'rejected') return 'rejected'
      state.queue = r.convs
      state.list_next = r.next
      state.list_done = r.next === null
      continue
    }
    const { conv, cursor } = state.current
    const r = await settle(() => run.work('messages', () => messagePage(run, conn, conv, cursor, mode)))
    if (r === 'unavailable') return 'unavailable'
    if (r.kind === 'rate') {
      await run.sleep('rate', r.seconds * 1000)
      continue
    }
    if (r.kind === 'rejected') return 'rejected'
    if (r.kind === 'inactive') return 'inactive'
    totals.captured += r.captured
    totals.existing += r.existing
    for (const [reason, n] of Object.entries(r.skipped)) totals.skipped[reason] = (totals.skipped[reason] ?? 0) + n
    if (r.next === null) state.current = null
    else state.current = { conv, cursor: r.next }
  }
}
