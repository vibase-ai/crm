// [[CHN1125]] ([[CHN213]] D12): the owner's settings form for each installed kit provider that declares settings (Zernio's API key and webhook secret, for one), on the Connected accounts page.
// The index is `GET /connector-settings`; a secret is write-only here (shown as set or not set, never filled) and the form sends only the secrets that were typed. Every string from the server is rendered as text.
import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, CommandBlock, ConfirmDialog, Field, SettingsSection } from '@vibase/ui/components'
import type { Api } from '../session/api.js'
import type { ProviderSettingsView } from '../session/types.js'

export type ProviderSettingsApi = Pick<Api, 'providerSettings' | 'saveProviderSettings' | 'removeProviderSettings'>

const UNREADABLE = 'The connector settings could not be read.'
const SAVE_FAILED = 'The settings could not be saved.'

type Load = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; providers: ProviderSettingsView[] }

export function ProviderSettings({ api }: { api: ProviderSettingsApi }) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Retry's trigger
  useEffect(() => {
    let current = true
    setLoad({ kind: 'loading' })
    void (async () => {
      try {
        const r = await api.providerSettings()
        if (!current) return
        setLoad(
          r.status === 200 && Array.isArray(r.body?.providers)
            ? { kind: 'ready', providers: r.body.providers }
            : { kind: 'error' },
        )
      } catch {
        if (current) setLoad({ kind: 'error' })
      }
    })()
    return () => {
      current = false
    }
  }, [api, attempt])

  if (load.kind === 'loading') return null
  if (load.kind === 'ready' && load.providers.length === 0) return null
  return (
    <SettingsSection
      title="Connector settings"
      description="What the installed connectors need before they can connect."
    >
      {load.kind === 'error' ? (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="error">{UNREADABLE}</Alert>
          <Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
            Retry provider settings
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {load.providers.map((p) => (
            <ProviderForm key={p.provider} api={api} initial={p} />
          ))}
        </div>
      )}
    </SettingsSection>
  )
}

const plainOf = (v: ProviderSettingsView) =>
  Object.fromEntries(v.settings.filter((s) => !s.secret).map((s) => [s.name, s.value ?? '']))

function ProviderForm({ api, initial }: { api: ProviderSettingsApi; initial: ProviderSettingsView }) {
  const [view, setView] = useState(initial)
  const [plain, setPlain] = useState<Record<string, string>>(plainOf(initial))
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)

  const show = useCallback((v: ProviderSettingsView) => {
    setView(v)
    setPlain(plainOf(v))
    setSecrets({})
  }, [])

  async function run(call: () => ReturnType<ProviderSettingsApi['saveProviderSettings']>, done: string) {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const r = await call()
      if (r.status === 200 && r.body) {
        show(r.body)
        setNotice(done)
      } else setError(r.message ?? SAVE_FAILED)
    } catch {
      setError(SAVE_FAILED)
    } finally {
      setBusy(false)
    }
  }

  const save = () =>
    run(
      () =>
        api.saveProviderSettings(view.provider, {
          settings: Object.fromEntries(Object.entries(plain).map(([k, v]) => [k, v.trim() === '' ? null : v])),
          secrets: Object.fromEntries(Object.entries(secrets).filter(([, v]) => v.trim() !== '')),
        }),
      'Saved.',
    )

  return (
    <fieldset aria-label={`${view.provider} settings`} className="flex flex-col gap-3 border-0 p-0">
      <h3 className="text-base font-medium">{view.provider}</h3>
      <p className="text-sm text-muted-foreground">Used by {view.connectors.join(', ')}.</p>
      {view.redirect_uri ? (
        <div className="flex flex-col gap-1">
          <p className="text-sm">{`Add this redirect URI to the app registration at ${view.provider}:`}</p>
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
                label={s.name}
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
              label={s.name}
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
          {`Save ${view.provider}`}
        </Button>
        {view.settings.some((x) => x.set) ? (
          <Button variant="secondary" busy={busy} onClick={() => setConfirming(true)}>
            {`Remove ${view.provider}`}
          </Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Remove the ${view.provider} settings?`}
        description={`${view.connectors.join(', ')} will stop working until the ${view.provider} settings are saved again.`}
        cancelLabel="Cancel"
        confirmLabel="Remove"
        destructive
        onConfirm={() => void run(() => api.removeProviderSettings(view.provider), 'Removed.')}
      />
    </fieldset>
  )
}
