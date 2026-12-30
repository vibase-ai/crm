// [[UI1145]] D6 ([[CHN1125]] 1125.13-1125.16, [[CHN213]] D12): the settings form of a kit provider in its channel's setup view, moved out of the old Connector settings card. A secret is write-only
// (shown as set or not set, never filled) and Save sends only the secrets that were typed. Remove is on the Channels card's row, not here. Every string from the server is rendered as text.
import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, CommandBlock, Field } from '@vibase/ui/components'
import type { Api } from '../session/api.js'
import type { ProviderSettingsView } from '../session/types.js'
import { label, labels } from './labels.js'

export type ChannelFormApi = Pick<Api, 'providerSetting' | 'saveProviderSettings'>

export const UNREADABLE = 'The connector settings could not be read.'
const SAVE_FAILED = 'The settings could not be saved.'

type Load =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'missing' }
  | { kind: 'ready'; entry: ProviderSettingsView }

/** `connector_settings.get` of one provider. With `enabled` false (the non-owner, [[CHN749]] P1) nothing is requested. */
export function useProviderEntry(api: ChannelFormApi, provider: string, enabled: boolean) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Retry's trigger
  useEffect(() => {
    if (!enabled) return
    if (provider === '') return setLoad({ kind: 'missing' })
    let current = true
    setLoad({ kind: 'loading' })
    void (async () => {
      try {
        const r = await api.providerSetting(provider)
        if (!current) return
        if (r.status === 200 && r.body) setLoad({ kind: 'ready', entry: r.body })
        else setLoad(r.status === 404 && r.code === 'not_found' ? { kind: 'missing' } : { kind: 'error' })
      } catch {
        if (current) setLoad({ kind: 'error' })
      }
    })()
    return () => {
      current = false
    }
  }, [api, provider, enabled, attempt])
  return { load, retry: () => setAttempt((n) => n + 1) }
}

const plainOf = (v: ProviderSettingsView) =>
  Object.fromEntries(v.settings.filter((s) => !s.secret).map((s) => [s.name, s.value ?? '']))

export function ChannelForm({ api, initial }: { api: ChannelFormApi; initial: ProviderSettingsView }) {
  const [view, setView] = useState(initial)
  const [plain, setPlain] = useState<Record<string, string>>(plainOf(initial))
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const name = label(view.provider)

  const show = useCallback((v: ProviderSettingsView) => {
    setView(v)
    setPlain(plainOf(v))
    setSecrets({})
  }, [])

  async function save() {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const r = await api.saveProviderSettings(view.provider, {
        settings: Object.fromEntries(Object.entries(plain).map(([k, v]) => [k, v.trim() === '' ? null : v])),
        secrets: Object.fromEntries(Object.entries(secrets).filter(([, v]) => v.trim() !== '')),
      })
      if (r.status === 200 && r.body) {
        show(r.body)
        setNotice('Saved.')
      } else setError(r.message ?? SAVE_FAILED)
    } catch {
      setError(SAVE_FAILED)
    } finally {
      setBusy(false)
    }
  }

  return (
    <fieldset aria-label={`${name} settings`} className="flex flex-col gap-3 border-0 p-0">
      <p className="text-sm text-muted-foreground">Used by {labels(view.connectors)}.</p>
      {view.redirect_uri ? (
        <div className="flex flex-col gap-1">
          <p className="text-sm">{`Add this redirect URI to the app registration at ${name}:`}</p>
          <CommandBlock command={view.redirect_uri} label="redirect URI" />
        </div>
      ) : null}
      {error ? <Alert variant="error">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}
      {view.settings.map((s) => (
        <div key={s.name} className="flex flex-col gap-1">
          {s.secret ? (
            <>
              <Field
                label={label(s.name)}
                name={s.name}
                type="password"
                autoComplete="new-password"
                value={secrets[s.name] ?? ''}
                onChange={(value) => setSecrets((m) => ({ ...m, [s.name]: value }))}
              />
              <p className="text-xs text-muted-foreground">{s.set ? 'Set' : 'Not set'}</p>
            </>
          ) : (
            <Field
              label={label(s.name)}
              name={s.name}
              autoComplete="off"
              value={plain[s.name] ?? ''}
              onChange={(value) => setPlain((m) => ({ ...m, [s.name]: value }))}
            />
          )}
        </div>
      ))}
      <div className="flex gap-2">
        <Button busy={busy} onClick={() => void save()}>
          Save
        </Button>
      </div>
    </fieldset>
  )
}

export type ProviderEntry = ReturnType<typeof useProviderEntry>

export function ChannelFormView({
  api,
  provider,
  entry,
}: {
  api: ChannelFormApi
  provider: string
  entry: ProviderEntry
}) {
  const { load, retry } = entry
  const name = label(provider)
  if (load.kind === 'missing') return <p className="text-sm break-all">{`There is no channel called ${provider}.`}</p>
  if (load.kind === 'loading') return <p className="text-sm text-muted-foreground">{`Loading ${name} settings…`}</p>
  if (load.kind === 'error')
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert variant="error">{UNREADABLE}</Alert>
        <Button variant="secondary" onClick={retry}>
          Retry
        </Button>
      </div>
    )
  return <ChannelForm api={api} initial={load.entry} />
}
