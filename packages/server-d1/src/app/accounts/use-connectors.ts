// [[CHN211]] D8, [[CHN1178]] D7: the installed connectors (`schema.get`'s `connectors`): those that connect in the browser (`connect: 'oauth'`), which the page offers Connect and Reconnect for, and those that sync on request (`syncable`), which get Sync now. Read only for a person who
// may connect (`connections:write`); a read that fails leaves both empty and the page as it was, because the buttons are an addition and nothing else on the page depends on them.
import { useEffect, useMemo, useState } from 'react'
import type { Api } from '../session/api.js'
import type { ConnectorAbilities } from './view-model.js'

export interface InstalledConnectors {
  /** The ids that connect in the browser, in the order `schema.get` lists them. */
  oauth: string[]
  abilities: ConnectorAbilities
}
const NONE: { oauth: string[]; syncable: string[] } = { oauth: [], syncable: [] }

export function useConnectors(api: Pick<Api, 'connectors'>, canConnect: boolean): InstalledConnectors {
  const [ids, setIds] = useState(NONE)
  useEffect(() => {
    if (!canConnect) return
    let current = true
    void (async () => {
      try {
        const r = await api.connectors()
        if (current && r.status >= 200 && r.status < 300 && r.body)
          setIds({
            oauth: r.body.filter((c) => c.connect === 'oauth').map((c) => c.id),
            syncable: r.body.filter((c) => c.syncable).map((c) => c.id),
          })
      } catch {
        // The buttons are not offered; nothing else changes.
      }
    })()
    return () => {
      current = false
    }
  }, [api, canConnect])
  const shown = canConnect ? ids : NONE
  return useMemo(
    () => ({ oauth: shown.oauth, abilities: { oauth: new Set(shown.oauth), syncable: new Set(shown.syncable) } }),
    [shown],
  )
}
