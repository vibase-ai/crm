// [[UI1145]] D2, D4: the owner's list page holds one read, `connector_settings.list`: Gmail's entry first, then the kit providers'. Gmail's part is shaped as `useGmailSettings`'s answer
// (the page's Connect Gmail and the card read it), the rest is the card's kit rows. With `enabled` false (the non-owner, [[CHN749]] P1) nothing is ever requested.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Api } from '../session/api.js'
import {
  type ConnectorSettingsEntry,
  type GmailSettingsView,
  isGmailEntry,
  type ProviderSettingsView,
} from '../session/types.js'
import type { GmailSettings } from './gmail-panel.js'

export type ChannelsApi = Pick<Api, 'providerSettings'>

type Load =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; gmail: GmailSettingsView; kit: ProviderSettingsView[]; revision: number }

export interface Channels {
  load: Load
  /** Gmail's part, as the page and the card have always read it. */
  gmail: GmailSettings
  /** A kit write's answer is the provider's new entry. */
  replaceKit(entry: ProviderSettingsView): void
  /** Reads the list again, from "loading". */
  reread(): void
}

/** The list as Gmail's entry and the rest, or null when the answer does not hold Gmail's entry. */
function split(entries: ConnectorSettingsEntry[]): { gmail: GmailSettingsView; kit: ProviderSettingsView[] } | null {
  const gmail = entries.find(isGmailEntry)
  if (!gmail) return null
  return { gmail, kit: entries.filter((e): e is ProviderSettingsView => !isGmailEntry(e)) }
}

export function useChannels(api: ChannelsApi, enabled: boolean): Channels {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const revision = useRef(0)
  const show = useCallback((parts: { gmail: GmailSettingsView; kit: ProviderSettingsView[] }) => {
    revision.current += 1
    setLoad({ kind: 'ready', ...parts, revision: revision.current })
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Retry's (and a re-read's) trigger: bumping it re-runs the read
  useEffect(() => {
    if (!enabled) return
    let current = true
    setLoad({ kind: 'loading' })
    void (async () => {
      try {
        const r = await api.providerSettings()
        if (!current) return
        const parts = r.status === 200 && Array.isArray(r.body) ? split(r.body) : null
        if (parts) show(parts)
        else setLoad({ kind: 'error' })
      } catch {
        if (current) setLoad({ kind: 'error' })
      }
    })()
    return () => {
      current = false
    }
  }, [api, enabled, attempt, show])

  async function recount(): Promise<void> {
    if (!enabled) return
    try {
      const r = await api.providerSettings()
      const parts = r.status === 200 && Array.isArray(r.body) ? split(r.body) : null
      if (!parts) return
      const count = parts.gmail.gmail.connections
      setLoad((l) =>
        l.kind === 'ready' ? { ...l, gmail: { ...l.gmail, gmail: { ...l.gmail.gmail, connections: count } } } : l,
      )
    } catch {
      // The count stays as it was; a write that needs another one is answered `409` with the right number.
    }
  }

  const reread = useCallback(() => setAttempt((n) => n + 1), [])
  const gmail: GmailSettings = {
    load: load.kind === 'ready' ? { kind: 'ready', view: load.gmail, revision: load.revision } : { kind: load.kind },
    configured: load.kind === 'ready' && load.gmail.configured,
    replace: (view) =>
      setLoad((l) => {
        if (l.kind !== 'ready') return l
        revision.current += 1
        return { ...l, gmail: view, revision: revision.current }
      }),
    reread,
    recount: () => void recount(),
  }
  return {
    load,
    gmail,
    replaceKit: (entry) =>
      setLoad((l) =>
        l.kind === 'ready' ? { ...l, kit: l.kit.map((k) => (k.provider === entry.provider ? entry : k)) } : l,
      ),
    reread,
  }
}
