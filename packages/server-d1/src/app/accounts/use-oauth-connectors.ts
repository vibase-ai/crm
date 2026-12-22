// [[CHN211]] D8: the installed connectors that connect in the browser (`schema.get`'s `connectors`, `connect: 'oauth'`), which the page offers Connect for. Read only for a person who may connect (`connections:write`); a read that fails
// leaves the list empty and the page as it was, because the buttons are an addition and nothing else on the page depends on them.
import { useEffect, useState } from 'react'
import type { Api } from '../session/api.js'

export function useOAuthConnectors(api: Pick<Api, 'connectors'>, canConnect: boolean): string[] {
  const [ids, setIds] = useState<string[]>([])
  useEffect(() => {
    if (!canConnect) return
    let current = true
    void (async () => {
      try {
        const r = await api.connectors()
        if (current && r.status >= 200 && r.status < 300 && r.body)
          setIds(r.body.filter((c) => c.connect === 'oauth').map((c) => c.id))
      } catch {
        // The buttons are not offered; nothing else changes.
      }
    })()
    return () => {
      current = false
    }
  }, [api, canConnect])
  return canConnect ? ids : []
}
