// [[UI468]] D6, D7, D8 ([[UI458]]): the settings view at `/app/accounts?connection=<id>`. The logic is `settings-model.ts`; this file reads the connection, draws the form (the owner with `connections:write`) or the read-only view (everyone else) and runs Save and Disconnect.
// Every string from the vault is rendered as text, never markup.
import { useEffect, useId, useRef, useState } from 'react'
import {
  Alert,
  Button,
  ChoiceGroup,
  ListEditor,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  StatusBadge,
  ui,
} from '@vibase/ui/components'
import type { Api } from '../session/api.js'
import type { ConnectionRecord } from '../session/types.js'
import { DisconnectDialog } from './disconnect-dialog.js'
import {
  addressErrorText,
  buildUpdate,
  CALENDAR_SCOPE,
  CALENDAR_SWITCHES,
  calendarErrorText,
  type ContactCreation,
  saveAction,
  SYSTEM_LABEL_OPTIONS,
  type SettingsValues,
  valuesFromRecord,
} from './settings-model.js'
import { useConnectGmail } from './use-connect-gmail.js'
import { useConnectors } from './use-connectors.js'
import { abilitiesOf, disconnected, statusOf } from './view-model.js'

export type SettingsApi = Pick<
  Api,
  'connection' | 'identity' | 'updateConnection' | 'deleteConnection' | 'authorizeGmail' | 'connectors'
>

export interface ConnectionSettingsProps {
  api: SettingsApi
  connectionId: string
  /** `me.get`'s user id: only the connection's owner edits. */
  userId: string
  /** The person owns the workspace, which only changes what a refused Reconnect says. */
  workspaceOwner: boolean
  scopes: readonly string[]
  /** The seam for a full-page load: back to `/app/accounts` after Disconnect, or to Google on Reconnect; default `window.location.assign`. */
  navigate?: (url: string) => void
}

type Load =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'not-connected' }
  | { kind: 'ready'; record: ConnectionRecord; address: string | null; identityKind: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UNREADABLE = 'The mailbox could not be read. Try again.'
/** What the heading says when the identity could not be read: Gmail's name only for a Gmail connection ([[CHN1163]]: an Outlook connection never shows it). */
const fallbackName = (record: ConnectionRecord) =>
  record.connector ? 'The address could not be read' : 'Gmail account'
const ADDRESS_HELP =
  "Microsoft does not report a personal account's own address, so Vibase may have the wrong one. Sends leave from this address, so it must be a mailbox you can send as."
const READ_ONLY_LINE = 'Only the person who connected this mailbox can change its settings.'
const CONTACT_OPTIONS: { value: ContactCreation; label: string }[] = [
  { value: 'sent', label: 'People I send mail to' },
  { value: 'sent_and_received', label: 'Everyone I exchange mail with' },
  { value: 'none', label: 'Nobody' },
]
const nameOfLabel = (id: string) => SYSTEM_LABEL_OPTIONS.find((o) => o.id === id)?.name ?? id

export const BackLink = () => (
  <ui.Button asChild variant="link">
    <a href="/app/accounts">Back to Connected accounts</a>
  </ui.Button>
)

export function ConnectionSettings({
  api,
  connectionId,
  userId,
  workspaceOwner,
  scopes,
  navigate = (url) => window.location.assign(url),
}: ConnectionSettingsProps) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // [[CHN1178]] D10: the badge's words come from what the connection can do, as the row's do; read under the same permission, so both pages agree.
  const { abilities } = useConnectors(api, scopes.includes('connections:write'))
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Retry's (and a refused save's) trigger: bumping it re-runs the read
  useEffect(() => {
    // D6: a malformed id is the same as an unknown one, and asks nothing.
    if (!UUID.test(connectionId)) return setLoad({ kind: 'not-connected' })
    let current = true
    setLoad({ kind: 'loading' })
    void (async () => {
      try {
        const r = await api.connection(connectionId)
        if (!current) return
        if (r.status === 404) return setLoad({ kind: 'not-connected' })
        if (r.status < 200 || r.status >= 300 || !r.body) return setLoad({ kind: 'error' })
        let identity: { value: string; kind: string } | null = null
        try {
          identity = (await api.identity(r.body.identity_id)).body
        } catch {
          identity = null
        }
        if (current)
          setLoad({
            kind: 'ready',
            record: r.body,
            address: identity?.value ?? null,
            identityKind: identity?.kind ?? null,
          })
      } catch {
        if (current) setLoad({ kind: 'error' })
      }
    })()
    return () => {
      current = false
    }
  }, [api, connectionId, attempt])

  const address = load.kind === 'ready' ? load.address || fallbackName(load.record) : null
  useEffect(() => {
    if (address) document.title = `${address} · Connected accounts · Vibase`
  }, [address])

  if (load.kind === 'not-connected')
    return (
      <SettingsPage title="Connected accounts">
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm">This mailbox is not connected.</p>
          <BackLink />
        </div>
      </SettingsPage>
    )
  if (load.kind === 'error')
    return (
      <SettingsPage title="Connected accounts" error={UNREADABLE}>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </Button>
          <BackLink />
        </div>
      </SettingsPage>
    )
  if (load.kind === 'loading')
    return (
      <SettingsPage title="Connected accounts" loading>
        {null}
      </SettingsPage>
    )

  return (
    <SettingsBody
      api={api}
      record={load.record}
      address={address ?? ''}
      addressRead={load.address}
      addressEditable={
        load.record.owner_id === userId &&
        scopes.includes('connections:write') &&
        Boolean(load.record.connector) &&
        load.identityKind === 'email' &&
        load.address !== null
      }
      editable={load.record.owner_id === userId && scopes.includes('connections:write')}
      canDisconnect={scopes.includes('connections:write')}
      own={load.record.owner_id === userId}
      workspaceOwner={workspaceOwner}
      reconnectable={abilitiesOf(load.record, abilities).reconnectable}
      navigate={navigate}
      reload={() => setAttempt((n) => n + 1)}
    />
  )
}

function SettingsBody({
  api,
  record,
  address: loadedAddress,
  addressRead,
  addressEditable,
  editable,
  canDisconnect,
  own,
  workspaceOwner,
  reconnectable,
  navigate,
  reload,
}: {
  api: SettingsApi
  record: ConnectionRecord
  address: string
  /** The address as read (null when it could not be): the field's initial value. */
  addressRead: string | null
  /** [[CHN1163]] D29: the field is offered (the owner, a connector connection, an email identity). */
  addressEditable: boolean
  editable: boolean
  canDisconnect: boolean
  own: boolean
  workspaceOwner: boolean
  /** [[CHN1178]] D10: the connection can be reconnected in the browser, which decides the badge's words. */
  reconnectable: boolean
  navigate: (url: string) => void
  reload: () => void
}) {
  const id = useId()
  const [address, setAddress] = useState(loadedAddress)
  const [base, setBase] = useState<SettingsValues>(() => valuesFromRecord(record, addressRead ?? ''))
  const [values, setValues] = useState<SettingsValues>(base)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const inFlight = useRef(false)
  const status = statusOf(record.status, reconnectable)
  // [[CHN1178]] D12: sections by what the connection's capture honours. Labels and Calendar are Google's; blocked senders, filters and contact creation apply to any connection that captures.
  const google = record.provider === 'google'
  const captures = record.capabilities?.includes('capture') ?? true
  // 986.6: Reconnect only for the connection's owner (a reconnect moves ownership to whoever consents, [[UI458]] D3), who can write.
  const reconnect = useConnectGmail(api, workspaceOwner, navigate)

  const plan = buildUpdate(base, values)
  const edit = (next: Partial<SettingsValues>) => {
    setSaved(false)
    setValues((v) => ({ ...v, ...next }))
  }

  async function save(): Promise<void> {
    if (inFlight.current) return
    setSaved(false)
    setFormError(null)
    if (plan.kind === 'unchanged') return
    if (plan.kind === 'invalid') return setFormError(plan.message)
    inFlight.current = true
    setBusy(true)
    try {
      const r = await api.updateConnection(record.id, plan.body)
      const action = saveAction(r)
      if (action === 'saved' && r.body) {
        // D7: the form shows what the vault stored (it normalises blocked senders), not what was sent. An address that changed is read again: the connection now has another identity.
        let stored = base.address
        if (plan.body.address !== undefined) {
          stored = plan.body.address.toLowerCase()
          try {
            stored = (await api.identity(r.body.identity_id)).body?.value ?? stored
          } catch {}
          setAddress(stored)
        }
        const next = valuesFromRecord(r.body, stored)
        setBase(next)
        setValues(next)
        setSaved(true)
      } else if (action === 'reload') reload()
      else
        setFormError(
          (plan.body.address !== undefined ? addressErrorText(r) : null) ??
            r.message ??
            `The settings could not be saved (${r.code ?? r.status}). Try again.`,
        )
    } catch {
      setFormError('The settings could not be saved. Check your connection and try again.')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  async function disconnect(): Promise<void> {
    const r = await api.deleteConnection(record.id)
    if (!disconnected(r)) throw new Error(`Could not disconnect ${address} (${r.code ?? r.status}). Try again.`)
    navigate('/app/accounts')
  }

  return (
    <>
      <SettingsPage
        title={address}
        actions={
          <>
            <BackLink />
            {canDisconnect ? (
              <Button variant="destructive" onClick={() => setConfirming(true)}>
                Disconnect
              </Button>
            ) : null}
          </>
        }
      >
        <div className="flex flex-col gap-6">
          <div className="flex items-center gap-2">
            <StatusBadge tone={status.tone}>{status.text}</StatusBadge>
          </div>
          {reconnect.notice ? <Alert variant="error">{reconnect.notice}</Alert> : null}
          {editable ? (
            <>
              {addressEditable ? (
                <SettingsSection title="Address">
                  <SettingsRow label="Email address" description={ADDRESS_HELP} htmlFor={`${id}-address`}>
                    <ui.Input
                      id={`${id}-address`}
                      type="email"
                      autoComplete="off"
                      value={values.address}
                      onChange={(e) => edit({ address: e.currentTarget.value })}
                    />
                  </SettingsRow>
                </SettingsSection>
              ) : null}
              {google ? <LabelsSection id={id} values={values} edit={edit} /> : null}
              {captures ? <CaptureSections id={id} values={values} edit={edit} /> : null}
              {google ? (
                <CalendarSection
                  id={id}
                  record={record}
                  values={values}
                  edit={edit}
                  reconnect={{ start: () => void reconnect.connect(), busy: reconnect.busy }}
                />
              ) : null}
              {formError ? <Alert variant="error">{formError}</Alert> : null}
              {saved ? <Alert variant="success">Saved.</Alert> : null}
              <div>
                <Button busy={busy} disabled={plan.kind === 'unchanged'} onClick={() => void save()}>
                  Save
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">{READ_ONLY_LINE}</p>
              <ReadOnlySections values={base} google={google} captures={captures} />
              {google ? <ReadOnlyCalendarSection record={record} values={base} /> : null}
            </>
          )}
        </div>
      </SettingsPage>
      {canDisconnect ? (
        <DisconnectDialog
          open={confirming}
          onOpenChange={setConfirming}
          address={address}
          anotherMembers={!own}
          onConfirm={disconnect}
        />
      ) : null}
    </>
  )
}

/** [[CHN1178]] D12: the sections of a connection that holds `capture`, whoever carries it: the host's capture applies the blocklist, the two filters and the contact policy to every connection. */
function CaptureSections({
  id,
  values,
  edit,
}: {
  id: string
  values: SettingsValues
  edit: (next: Partial<SettingsValues>) => void
}) {
  return (
    <>
      <SettingsSection
        title="Blocked senders"
        description="Mail from these addresses and domains is left out of this mailbox's capture. The workspace blocklist is separate and applies as well."
      >
        <ListEditor
          label="Blocked addresses and domains"
          values={values.blocked}
          onChange={(blocked) => edit({ blocked })}
          addLabel="Add blocked sender"
          placeholder="name@example.com or example.com"
          emptyText="None"
          emptyEntryMessage="Enter an address or a domain."
          duplicateMessage="Already blocked."
          max={500}
          maxMessage="A mailbox can block at most 500 senders."
        />
      </SettingsSection>
      <SettingsSection title="Filters">
        <div className="flex flex-col gap-4">
          <SettingsRow label="Leave out mail from group addresses" htmlFor={`${id}-group`}>
            <ui.Switch
              id={`${id}-group`}
              checked={values.excludeGroupAddresses}
              onCheckedChange={(excludeGroupAddresses) => edit({ excludeGroupAddresses })}
            />
          </SettingsRow>
          <SettingsRow label="Leave out mail from personal email domains" htmlFor={`${id}-personal`}>
            <ui.Switch
              id={`${id}-personal`}
              checked={values.excludePersonalDomains}
              onCheckedChange={(excludePersonalDomains) => edit({ excludePersonalDomains })}
            />
          </SettingsRow>
        </div>
      </SettingsSection>
      <SettingsSection title="Contacts" description="This applies to mail captured from now on.">
        <ChoiceGroup
          legend="Create contacts for"
          name={`${id}-contacts`}
          options={CONTACT_OPTIONS}
          value={values.contactCreation}
          onChange={(contactCreation) => edit({ contactCreation: contactCreation as ContactCreation })}
        />
      </SettingsSection>
    </>
  )
}

function LabelsSection({
  id,
  values,
  edit,
}: {
  id: string
  values: SettingsValues
  edit: (next: Partial<SettingsValues>) => void
}) {
  return (
    <SettingsSection
      title="Labels"
      description="Mail with any of these Gmail labels is captured. A label you made in Gmail is added by its id (it looks like Label_123)."
    >
      <div className="flex flex-col gap-4">
        {SYSTEM_LABEL_OPTIONS.map((o) => (
          <SettingsRow key={o.id} label={o.name} htmlFor={`${id}-${o.id}`}>
            <ui.Switch
              id={`${id}-${o.id}`}
              checked={values.labels.includes(o.id)}
              onCheckedChange={(on) =>
                edit({ labels: on ? [...values.labels, o.id] : values.labels.filter((l) => l !== o.id) })
              }
            />
          </SettingsRow>
        ))}
        <ListEditor
          label="Other labels"
          values={values.otherLabels}
          onChange={(otherLabels) => edit({ otherLabels })}
          addLabel="Add label"
          placeholder="Label_123"
          emptyText="None"
          emptyEntryMessage="Enter a label id."
          duplicateMessage="Already listed."
        />
      </div>
    </SettingsSection>
  )
}

function ReadOnlySections({
  values,
  google,
  captures,
}: {
  values: SettingsValues
  google: boolean
  captures: boolean
}) {
  const labels = [...values.labels.map(nameOfLabel), ...values.otherLabels]
  return (
    <>
      {google ? (
        <SettingsSection title="Labels" readOnly>
          <SettingsRow label="Captured labels">{labels.join(', ')}</SettingsRow>
        </SettingsSection>
      ) : null}
      {captures ? <ReadOnlyCaptureSections values={values} /> : null}
    </>
  )
}

function ReadOnlyCaptureSections({ values }: { values: SettingsValues }) {
  return (
    <>
      <SettingsSection
        title="Blocked senders"
        description="The workspace blocklist is separate and applies as well."
        readOnly
      >
        <SettingsRow label="Blocked addresses and domains">
          {values.blocked.length > 0 ? values.blocked.join(', ') : 'None'}
        </SettingsRow>
      </SettingsSection>
      <SettingsSection title="Filters" readOnly>
        <SettingsRow label="Mail from group addresses">
          {values.excludeGroupAddresses ? 'Left out' : 'Captured'}
        </SettingsRow>
        <SettingsRow label="Mail from personal email domains">
          {values.excludePersonalDomains ? 'Left out' : 'Captured'}
        </SettingsRow>
      </SettingsSection>
      <SettingsSection title="Contacts" readOnly>
        <SettingsRow label="Create contacts for" description="This applies to mail captured from now on.">
          <ChoiceGroup
            legend="Create contacts for"
            name="contacts"
            options={CONTACT_OPTIONS}
            value={values.contactCreation}
            onChange={() => {}}
            readOnly
          />
        </SettingsRow>
      </SettingsSection>
    </>
  )
}

const CALENDAR_DESCRIPTION =
  'Meetings on your primary Google Calendar are captured when someone on them is already a contact. Private and internal-only ones are left out unless you turn them on.'
const NOT_GRANTED = 'Calendar access was not granted'

const calendarGranted = (record: ConnectionRecord) => record.granted_scopes?.includes(CALENDAR_SCOPE) ?? false

/** [[CHN986]] ([[CHN983]] D17): the three switches, saved with the mail settings; without the permission, how to grant it. */
function CalendarSection({
  id,
  record,
  values,
  edit,
  reconnect,
}: {
  id: string
  record: ConnectionRecord
  values: SettingsValues
  edit: (next: Partial<SettingsValues>) => void
  reconnect: { start: () => void; busy: boolean }
}) {
  const granted = calendarGranted(record)
  const code = record.calendar_last_error_code
  return (
    <SettingsSection title="Calendar" description={CALENDAR_DESCRIPTION}>
      <div className="flex flex-col gap-4">
        {!granted ? <p className="text-sm">{NOT_GRANTED}</p> : null}
        {granted && code ? <Alert variant="error">{calendarErrorText(code)}</Alert> : null}
        {granted
          ? CALENDAR_SWITCHES.map((s) => (
              <SettingsRow key={s.field} label={s.label} htmlFor={`${id}-${s.field}`}>
                <ui.Switch
                  id={`${id}-${s.field}`}
                  checked={values[s.value]}
                  onCheckedChange={(on) => edit({ [s.value]: on })}
                />
              </SettingsRow>
            ))
          : null}
        {!granted || code === 'calendar_scope_missing' ? (
          <div>
            <Button variant="secondary" busy={reconnect.busy} onClick={reconnect.start}>
              Reconnect
            </Button>
          </div>
        ) : null}
      </div>
    </SettingsSection>
  )
}

function ReadOnlyCalendarSection({ record, values }: { record: ConnectionRecord; values: SettingsValues }) {
  if (!calendarGranted(record))
    return (
      <SettingsSection title="Calendar">
        <p className="text-sm">{NOT_GRANTED}</p>
      </SettingsSection>
    )
  return (
    <SettingsSection title="Calendar" readOnly>
      {record.calendar_last_error_code ? (
        <SettingsRow label="Last problem">{calendarErrorText(record.calendar_last_error_code)}</SettingsRow>
      ) : null}
      {CALENDAR_SWITCHES.map((s) => (
        <SettingsRow key={s.field} label={s.label}>
          {values[s.value] ? 'On' : 'Off'}
        </SettingsRow>
      ))}
    </SettingsSection>
  )
}
