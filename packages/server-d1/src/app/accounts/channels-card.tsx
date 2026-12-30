// [[UI828]] D3-D5 ([[CHN749]] P4, 749.1), [[UI1145]] D2-D5: the owner's Channels card on the Connected accounts list: one row per channel that is set up (Gmail and every installed kit provider, from one
// `connector_settings.list` read), Add for the rest, and Remove, which lives only here. A channel's form is its own view (`channel-view.tsx`).
// Every string from the vault is rendered as text, never markup.
import { useRef, useState } from 'react'
import {
  Alert,
  Button,
  ConfirmDialog,
  ResourceList,
  type ResourceListItem,
  SettingsSection,
  StatusBadge,
} from '@vibase/ui/components'
import type { Api } from '../session/api.js'
import type { GmailSettingsView, ProviderSettingsView } from '../session/types.js'
import { type Channel, channelHref, GMAIL_CHANNEL } from './channels.js'
import { UNREADABLE } from './channel-form.js'
import { KeysMissing } from './gmail-panel.js'
import { confirmTexts, panelState, secretUnusable } from './gmail-settings-model.js'
import { label, labels } from './labels.js'
import type { Channels } from './use-channels.js'

export type ChannelsCardApi = Pick<Api, 'removeGmailSettings' | 'removeProviderSettings'>

const NONE_YET = 'No channel set up yet.'
const REMOVED = 'Removed. It takes effect within a minute.'
const KIT_REMOVED = 'Removed.'
const KIT_REMOVE_FAILED = 'The settings could not be removed. Try again.'
const SECRET_AGAIN = 'Enter the client secret again'

interface Confirmation {
  /** Which opening of the dialog this is: a second one (the server's `409`) must not be closed by the first. */
  id: number
  count: number
}

/** The row of a channel that has one (D3): `setup` and `keys-missing` have none. */
function gmailRow(view: GmailSettingsView, onRemove: () => void): ResourceListItem | null {
  const base = { id: GMAIL_CHANNEL.id, title: GMAIL_CHANNEL.label }
  const href = channelHref(GMAIL_CHANNEL)
  switch (panelState(view)) {
    case 'deployment':
      return {
        ...base,
        status: <StatusBadge tone="neutral">Set by the deployment</StatusBadge>,
        actions: [{ label: 'View', href }],
      }
    case 'configured': {
      const { problems } = view.gmail
      const attention = problems.length > 0
      return {
        ...base,
        status: (
          <StatusBadge tone={attention ? 'warning' : 'success'}>{attention ? 'Needs attention' : 'Set up'}</StatusBadge>
        ),
        ...(attention ? { meta: [secretUnusable(view) ? SECRET_AGAIN : problems.join(', ')] } : {}),
        actions: [
          { label: 'Edit', href },
          { label: 'Remove', destructive: true, onClick: onRemove },
        ],
      }
    }
    default:
      return null
  }
}

/** [[UI1145]] D3: a kit provider's state. `none`: no setting is set, so no row and it is offered under Add. */
const kitState = (e: ProviderSettingsView): 'none' | 'set-up' | 'attention' =>
  !e.settings.some((s) => s.set) ? 'none' : e.configured ? 'set-up' : 'attention'

const kitChannel = (e: ProviderSettingsView): Channel => ({ id: e.provider, label: label(e.provider) })

function kitRow(entry: ProviderSettingsView, onRemove: () => void): ResourceListItem | null {
  const state = kitState(entry)
  if (state === 'none') return null
  const channel = kitChannel(entry)
  const missing = entry.settings.filter((s) => s.required && !s.set).map((s) => label(s.name))
  return {
    id: channel.id,
    title: channel.label,
    status:
      state === 'attention' ? (
        <StatusBadge tone="warning">Needs attention</StatusBadge>
      ) : (
        <StatusBadge tone="success">Set up</StatusBadge>
      ),
    meta: [
      `Used by ${labels(entry.connectors)}.`,
      ...(state === 'attention' ? [`Missing: ${missing.join(', ')}`] : []),
    ],
    actions: [
      { label: 'Edit', href: channelHref(channel) },
      { label: 'Remove', destructive: true, onClick: onRemove },
    ],
  }
}

export function ChannelsCard({ api, channels }: { api: ChannelsCardApi; channels: Channels }) {
  const [adding, setAdding] = useState(false)
  const [removed, setRemoved] = useState<string | null>(null)
  const [alert, setAlert] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [kitConfirmation, setKitConfirmation] = useState<ProviderSettingsView | null>(null)
  const inFlight = useRef(false)
  const openings = useRef(0)
  const { gmail } = channels
  const { load } = gmail
  const view = load.kind === 'ready' ? load.view : null
  const state = view ? panelState(view) : null
  const kit = channels.load.kind === 'ready' ? channels.load.kit : []

  /** P5: the notice and the alert clear on the next action. */
  function clear(): void {
    setRemoved(null)
    setAlert(null)
  }
  const ask = (count: number) => setConfirmation({ id: ++openings.current, count })

  /** `confirmed`: the person said yes to a dialog that named mailboxes, the only way `confirm_reconnect` is sent (749.10). */
  async function remove(confirmed: boolean): Promise<void> {
    if (inFlight.current) return
    inFlight.current = true
    try {
      const r = await api.removeGmailSettings(confirmed)
      if (r.status === 200 && r.body) {
        gmail.replace(r.body)
        setRemoved(REMOVED)
      } else if (r.status === 409 && r.code === 'connections_exist' && r.connections !== undefined) {
        ask(r.connections)
      } else {
        setAlert(r.message ?? `The settings could not be removed (${r.code ?? r.status}). Try again.`)
        // P5: the server says the state is not what the row shows.
        if (r.status === 409 && (r.code === 'set_by_deployment' || r.code === 'instance_keys_missing')) gmail.reread()
      }
    } catch {
      setAlert('The settings could not be removed. Check your connection and try again.')
    } finally {
      inFlight.current = false
    }
  }

  /** D5: a kit provider's Remove, after its dialog. A `200` answers the cleared entry. */
  async function removeKit(entry: ProviderSettingsView): Promise<void> {
    if (inFlight.current) return
    inFlight.current = true
    try {
      const r = await api.removeProviderSettings(entry.provider)
      if (r.status === 200 && r.body) {
        channels.replaceKit(r.body)
        setRemoved(KIT_REMOVED)
      } else setAlert(r.message ?? KIT_REMOVE_FAILED)
    } catch {
      setAlert(KIT_REMOVE_FAILED)
    } finally {
      inFlight.current = false
    }
  }

  const gmailItem = view
    ? gmailRow(view, () => {
        clear()
        ask(view.gmail.connections)
      })
    : null
  const kitItems = kit.flatMap((e) => {
    const item = kitRow(e, () => {
      clear()
      setKitConfirmation(e)
    })
    return item ? [item] : []
  })
  const rows = [...(gmailItem ? [gmailItem] : []), ...kitItems]
  const addable = [
    ...(state === 'setup' ? [GMAIL_CHANNEL] : []),
    ...kit.filter((e) => kitState(e) === 'none').map(kitChannel),
  ]
  const texts = confirmation ? confirmTexts('remove', confirmation.count) : null

  return (
    <SettingsSection title="Channels" description="Where this workspace's conversations come from.">
      <div className="flex flex-col gap-4">
        {removed ? <Alert variant="success">{removed}</Alert> : null}
        {alert ? <Alert variant="error">{alert}</Alert> : null}
        {load.kind === 'loading' ? (
          <p className="text-sm text-muted-foreground">Loading channels…</p>
        ) : load.kind === 'error' ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="error">{UNREADABLE}</Alert>
            <Button
              variant="secondary"
              onClick={() => {
                clear()
                channels.reread()
              }}
            >
              Retry
            </Button>
          </div>
        ) : (
          <>
            {state === 'keys-missing' && view ? (
              <Alert variant="error">
                <KeysMissing view={view} />
              </Alert>
            ) : null}
            {rows.length > 0 || state !== 'keys-missing' ? (
              <ResourceList label="Channels" items={rows} emptyText={NONE_YET} />
            ) : null}
            {addable.length > 0 ? (
              <div className="flex flex-col items-start gap-3">
                <Button
                  variant="secondary"
                  onClick={() => {
                    clear()
                    setAdding((open) => !open)
                  }}
                >
                  Add
                </Button>
                {adding ? (
                  <div className="w-full">
                    <ResourceList
                      label="Channels you can add"
                      items={addable.map((c) => ({
                        id: c.id,
                        title: c.label,
                        actions: [{ label: 'Set up', href: channelHref(c) }],
                      }))}
                      emptyText=""
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
      {confirmation && texts ? (
        <ConfirmDialog
          key={confirmation.id}
          open
          onOpenChange={(open) => {
            if (!open) setConfirmation((c) => (c?.id === confirmation.id ? null : c))
          }}
          title={texts.title}
          description={texts.description}
          cancelLabel="Cancel"
          confirmLabel={texts.confirmLabel}
          destructive
          onConfirm={() => remove(confirmation.count > 0)}
        />
      ) : null}
      {kitConfirmation ? (
        <ConfirmDialog
          key={kitConfirmation.provider}
          open
          onOpenChange={(open) => {
            if (!open) setKitConfirmation(null)
          }}
          title={`Remove the ${label(kitConfirmation.provider)} settings?`}
          description={`${labels(kitConfirmation.connectors)} will stop working until the ${label(kitConfirmation.provider)} settings are saved again.`}
          cancelLabel="Cancel"
          confirmLabel="Remove"
          destructive
          onConfirm={() => removeKit(kitConfirmation)}
        />
      ) : null}
    </SettingsSection>
  )
}
