// [[UI30]] D8: the calls the pages make. A fresh token from Clerk per request, sent only as `Authorization: Bearer`.
import type {
  AgentRecord,
  ConnectionPurgeRecord,
  ConnectionRecord,
  ContactMatch,
  ErasurePreview,
  ErasureRecord,
  ErasureRequest,
  FormRecord,
  GmailSaveBody,
  ProviderSaveBody,
  ConnectorSettingsEntry,
  ProviderSettingsView,
  GmailSettingsView,
  IdentityMatch,
  Me,
} from './types.js'

/** [[API1146]] D11: the kit providers' settings are the `connector_settings.*` operations on the meta surface, called with the session token like every other operation. */
export const APP_PROVIDER_SETTINGS_PATH = '/meta/v1/connector-settings'
/** [[API1147]] D11: Gmail is one of those providers, `{provider}` `gmail`. */
const GMAIL_PROVIDER = 'gmail'

const gmailPath = () => `${APP_PROVIDER_SETTINGS_PATH}/${GMAIL_PROVIDER}`

export interface ApiResult<T> {
  status: number
  body: T | null
  /** Clerk had no token to give, so no request was made: the session is gone. */
  noToken?: true
  /** The `error.code` of a non-2xx answer, when it has one ([[UI467]] D3). */
  code?: string
  /** The `error.message` of a non-2xx answer, when it has one ([[UI468]] D7, D9: the server's words are shown). */
  message?: string
  /** A refused connector settings write's `error.details` ([[CHN748]]): which setting is wrong and why, never a value. */
  details?: { setting: string; message: string }[]
  /** A `409 connections_exist` answer's `error.connections`: how many mailboxes the change touches. */
  connections?: number
  /** A `409 preview_changed` answer's `error.preview`: what the erasure would do now ([[CORE880]]). */
  preview?: ErasurePreview
}
/** One installed connector as the accounts page needs it. */
export interface InstalledConnectorInfo {
  id: string
  connect: 'direct' | 'oauth'
  /** [[CHN1178]] D7: the connector declares `sync`: `connections.sync` starts a sync of its connection on request. */
  syncable: boolean
}
export interface Api {
  me(): Promise<ApiResult<Me>>
  /** Every agent: pages followed until `next_cursor` is null. */
  agents(): Promise<ApiResult<AgentRecord[]>>
  /** True when any agent has `disabled_at` null: pages are followed until one is found or the list ends (UI461 P4). */
  hasEnabledAgent(): Promise<ApiResult<boolean>>
  setDisabled(id: string, disabled: boolean): Promise<ApiResult<AgentRecord>>
  /** [[UI459]] D6: every form (`forms.list`), pages followed until `next_cursor` is null. */
  forms(): Promise<ApiResult<FormRecord[]>>
  /** [[UI467]] D2: every connection, pages followed until `next_cursor` is null. */
  connections(): Promise<ApiResult<ConnectionRecord[]>>
  /** [[CHN861]]: every disconnected connection (`state=disconnected`), pages followed the same way. */
  disconnectedConnections(): Promise<ApiResult<ConnectionRecord[]>>
  /** [[CHN861]]: every `connection_purges` record, pages followed the same way. */
  connectionPurges(): Promise<ApiResult<ConnectionPurgeRecord[]>>
  /** [[CHN861]]: `connection_purges.get`. */
  connectionPurge(id: string): Promise<ApiResult<ConnectionPurgeRecord>>
  /** [[CHN861]]: `connections.purge`; `202` carries the queued record. `confirm` is sent as typed. */
  purgeConnection(id: string, confirm: string): Promise<ApiResult<ConnectionPurgeRecord>>
  /** [[UI467]] D2, P5: a mailbox's address, the `value` of its own identity. */
  identityAddress(identityId: string): Promise<ApiResult<string>>
  /** [[CHN1163]] D29: `identities.get`, whole: the settings view needs the identity's kind as well as its value (an address is corrected only on an email one). */
  identity(identityId: string): Promise<ApiResult<{ value: string; kind: string }>>
  /** [[UI467]] D3: `connections.authorize` for Google; the body is the consent URL to navigate to. */
  authorizeGmail(): Promise<ApiResult<{ authorize_url: string; expires_at: string }>>
  /** [[CHN211]] D8: the installed connectors and how each connects (`schema.get`'s `connectors`): the page offers Connect for those whose `connect` is `oauth`. */
  connectors(): Promise<ApiResult<InstalledConnectorInfo[]>>
  /** [[CHN211]] D8: `connections.authorize { connector }`; the body is the provider's consent URL to navigate to. */
  authorizeConnector(connector: string): Promise<ApiResult<{ authorize_url: string; expires_at: string }>>
  /** [[UI468]] D6: `connections.get`. */
  connection(id: string): Promise<ApiResult<ConnectionRecord>>
  /** [[UI468]] D7: `connections.update` (PATCH), the changed fields only; the body is the returned record. */
  updateConnection(id: string, body: object): Promise<ApiResult<ConnectionRecord>>
  /** [[UI468]] D9: `connections.sync`; `202` carries `requested_at`. */
  syncConnection(id: string): Promise<ApiResult<{ requested_at: string }>>
  /** [[UI468]] D8: `connections.delete`; `204` has no body. */
  deleteConnection(id: string): Promise<ApiResult<null>>
  /** [[CHN737]] D8-D10 ([[CHN749]]): the owner's view of Gmail's settings, and the two writes, which answer the new view. */
  gmailSettings(): Promise<ApiResult<GmailSettingsView>>
  saveGmailSettings(body: GmailSaveBody): Promise<ApiResult<GmailSettingsView>>
  removeGmailSettings(confirmReconnect: boolean): Promise<ApiResult<GmailSettingsView>>
  /** [[API1146]] D11: `connector_settings.list` (the entries of the kit providers that declare settings), and `.update` (PATCH) and `.delete` on one of them; a write answers the new entry. */
  providerSettings(): Promise<ApiResult<ConnectorSettingsEntry[]>>
  /** [[UI1145]] D6: `connector_settings.get` of one kit provider; `404 not_found` for an id nothing installed declares. */
  providerSetting(provider: string): Promise<ApiResult<ProviderSettingsView>>
  saveProviderSettings(provider: string, body: ProviderSaveBody): Promise<ApiResult<ProviderSettingsView>>
  removeProviderSettings(provider: string): Promise<ApiResult<ProviderSettingsView>>
  /** [[CORE880]] (880.2): the live email identity holding exactly this address (the server normalises it). Never `identities.resolve`, which creates. */
  identitiesByAddress(address: string): Promise<ApiResult<IdentityMatch[]>>
  /** [[CORE880]]: the first 20 contacts whose name holds the text. */
  contactsByName(text: string): Promise<ApiResult<{ data: ContactMatch[]; next_cursor: string | null }>>
  contact(id: string): Promise<ApiResult<ContactMatch>>
  erasurePreview(contactId: string): Promise<ApiResult<ErasurePreview>>
  /** [[CORE875]] D12: irreversible. `202` carries the queued record, or the contact's unfinished one. */
  createErasure(body: ErasureRequest): Promise<ApiResult<ErasureRecord>>
  erasure(id: string): Promise<ApiResult<ErasureRecord>>
  /** The newest 50 (880.6): one page, never followed. */
  erasures(): Promise<ApiResult<ErasureRecord[]>>
}

/** A refusal's `error.details`, when it is a list of a setting and its message; anything else is left out. */
function settingDetails(value: unknown): { setting: string; message: string }[] | undefined {
  const is = (d: unknown): d is { setting: string; message: string } =>
    typeof (d as { setting?: unknown } | null)?.setting === 'string' &&
    typeof (d as { message?: unknown } | null)?.message === 'string'
  return Array.isArray(value) && value.every(is) ? value : undefined
}

export function createApi(deps: { origin: string; getToken(): Promise<string | null>; fetch: typeof fetch }): Api {
  async function call<T>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
    const token = await deps.getToken()
    if (!token) return { status: 401, body: null, noToken: true }
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await deps.fetch(`${deps.origin}${path}`, {
      method,
      headers,
      credentials: 'omit',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    let parsed: T | null = null
    try {
      parsed = (await res.json()) as T
    } catch {
      parsed = null
    }
    if (res.ok) return { status: res.status, body: parsed }
    const error = (
      parsed as {
        error?: {
          code?: unknown
          message?: unknown
          details?: unknown
          connections?: unknown
          preview?: unknown
        }
      } | null
    )?.error
    const details = settingDetails(error?.details)
    return {
      status: res.status,
      body: null,
      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
      ...(typeof error?.message === 'string' ? { message: error.message } : {}),
      ...(details ? { details } : {}),
      ...(typeof error?.connections === 'number' ? { connections: error.connections } : {}),
      ...(error?.preview ? { preview: error.preview as ErasurePreview } : {}),
    }
  }

  /** `identities.get` ([[CHN1163]] D29): the identity's value and kind. */
  async function identity(identityId: string): Promise<ApiResult<{ value: string; kind: string }>> {
    const r = await call<{ value: string; kind: string }>('GET', `/api/v1/identities/${encodeURIComponent(identityId)}`)
    const body =
      r.body && typeof r.body.value === 'string' ? { value: r.body.value, kind: String(r.body.kind ?? '') } : null
    return { ...r, body }
  }

  /** Every page of a list. A page is a request with its own token; a server that never ends the cursor is bounded, as `agents()` is. */
  async function every<T>(path: string, query = ''): Promise<ApiResult<T[]>> {
    const all: T[] = []
    let after: string | null = null
    for (let i = 0; i < 100; i++) {
      const r: ApiResult<{ data: T[]; next_cursor: string | null }> = await call(
        'GET',
        `${path}?limit=200${query}${after ? `&after=${encodeURIComponent(after)}` : ''}`,
      )
      if (r.status < 200 || r.status >= 300 || !r.body) return { ...r, body: null }
      all.push(...r.body.data)
      if (r.body.next_cursor === null) return { status: r.status, body: all }
      after = r.body.next_cursor
    }
    return { status: 200, body: all }
  }

  return {
    me: () => call<Me>('GET', '/meta/v1/me'),
    async agents() {
      const all: AgentRecord[] = []
      let after: string | null = null
      // A page is a request with its own token. A server that never ends the cursor is bounded, not trusted.
      for (let i = 0; i < 100; i++) {
        const r: ApiResult<{ data: AgentRecord[]; next_cursor: string | null }> = await call(
          'GET',
          `/meta/v1/agents?limit=200${after ? `&after=${encodeURIComponent(after)}` : ''}`,
        )
        if (r.status < 200 || r.status >= 300 || !r.body)
          return { status: r.status, body: null, ...(r.noToken ? { noToken: true as const } : {}) }
        all.push(...r.body.data)
        if (r.body.next_cursor === null) return { status: r.status, body: all }
        after = r.body.next_cursor
      }
      return { status: 200, body: all }
    },
    forms: () => every<FormRecord>('/meta/v1/forms'),
    async hasEnabledAgent() {
      let after: string | null = null
      // Stops at the first enabled agent. A server that never ends the cursor is bounded, as `agents()` is.
      for (let i = 0; i < 100; i++) {
        const r: ApiResult<{ data: AgentRecord[]; next_cursor: string | null }> = await call(
          'GET',
          `/meta/v1/agents?limit=200${after ? `&after=${encodeURIComponent(after)}` : ''}`,
        )
        if (r.status < 200 || r.status >= 300 || !r.body)
          return { status: r.status, body: null, ...(r.noToken ? { noToken: true as const } : {}) }
        if (r.body.data.some((a) => a.disabled_at === null)) return { status: r.status, body: true }
        if (r.body.next_cursor === null) return { status: r.status, body: false }
        after = r.body.next_cursor
      }
      return { status: 200, body: false }
    },
    setDisabled: (id, disabled) =>
      call<AgentRecord>('PATCH', `/meta/v1/agents/${encodeURIComponent(id)}`, { disabled }),
    connections: () => every<ConnectionRecord>('/meta/v1/connections'),
    disconnectedConnections: () => every<ConnectionRecord>('/meta/v1/connections', '&state=disconnected'),
    connectionPurges: () => every<ConnectionPurgeRecord>('/meta/v1/connection-purges'),
    connectionPurge: (id) => call<ConnectionPurgeRecord>('GET', `/meta/v1/connection-purges/${encodeURIComponent(id)}`),
    purgeConnection: (id, confirm) =>
      call<ConnectionPurgeRecord>('POST', `/meta/v1/connections/${encodeURIComponent(id)}/purge`, { confirm }),
    identity,
    async identityAddress(identityId) {
      const r = await identity(identityId)
      return { ...r, body: r.body ? r.body.value : null }
    },
    authorizeGmail: () =>
      call<{ authorize_url: string; expires_at: string }>('POST', '/meta/v1/connections/authorize', {
        provider: 'google',
      }),
    async connectors() {
      const r = await call<{ connectors?: InstalledConnectorInfo[] }>('GET', '/meta/v1/schema')
      return {
        ...r,
        body: Array.isArray(r.body?.connectors)
          ? r.body.connectors.map((c) => ({
              id: c.id,
              connect: c.connect === 'oauth' ? ('oauth' as const) : ('direct' as const),
              syncable: c.syncable === true,
            }))
          : null,
      }
    },
    authorizeConnector: (connector) =>
      call<{ authorize_url: string; expires_at: string }>('POST', '/meta/v1/connections/authorize', { connector }),
    connection: (id) => call<ConnectionRecord>('GET', `/meta/v1/connections/${encodeURIComponent(id)}`),
    updateConnection: (id, body) =>
      call<ConnectionRecord>('PATCH', `/meta/v1/connections/${encodeURIComponent(id)}`, body),
    syncConnection: (id) =>
      call<{ requested_at: string }>('POST', `/meta/v1/connections/${encodeURIComponent(id)}/sync`),
    deleteConnection: (id) => call<null>('DELETE', `/meta/v1/connections/${encodeURIComponent(id)}`),
    async identitiesByAddress(address) {
      const r = await call<{ data: IdentityMatch[] }>(
        'GET',
        `/api/v1/identities?kind=email&value=${encodeURIComponent(address)}`,
      )
      return { ...r, body: r.body ? r.body.data : null }
    },
    // [[CORE199]] D4: `*` is `ilike`'s wildcard.
    contactsByName: (text) =>
      call<{ data: ContactMatch[]; next_cursor: string | null }>(
        'GET',
        `/api/v1/contacts?${new URLSearchParams({ name: `ilike.*${text}*`, limit: '20' }).toString().replaceAll('%2A', '*')}`,
      ),
    contact: (id) => call<ContactMatch>('GET', `/api/v1/contacts/${encodeURIComponent(id)}`),
    erasurePreview: (contactId) => call<ErasurePreview>('POST', '/meta/v1/erasures/preview', { contact_id: contactId }),
    createErasure: (body) => call<ErasureRecord>('POST', '/meta/v1/erasures', body),
    erasure: (id) => call<ErasureRecord>('GET', `/meta/v1/erasures/${encodeURIComponent(id)}`),
    async erasures() {
      const r = await call<{ data: ErasureRecord[] }>('GET', '/meta/v1/erasures?sort=created_at&order=desc&limit=50')
      return { ...r, body: r.body ? r.body.data : null }
    },
    async providerSettings() {
      const r = await call<{ data: ConnectorSettingsEntry[] }>('GET', APP_PROVIDER_SETTINGS_PATH)
      // [[UI1145]] D2: the whole list, Gmail's entry first; the Channels card is drawn from it.
      return { ...r, body: r.body ? r.body.data : null }
    },
    providerSetting: (provider) =>
      call<ProviderSettingsView>('GET', `${APP_PROVIDER_SETTINGS_PATH}/${encodeURIComponent(provider)}`),
    saveProviderSettings: (provider, body) =>
      call<ProviderSettingsView>('PATCH', `${APP_PROVIDER_SETTINGS_PATH}/${encodeURIComponent(provider)}`, body),
    removeProviderSettings: (provider) =>
      call<ProviderSettingsView>('DELETE', `${APP_PROVIDER_SETTINGS_PATH}/${encodeURIComponent(provider)}`),
    gmailSettings: () => call<GmailSettingsView>('GET', gmailPath()),
    saveGmailSettings: (body) => call<GmailSettingsView>('PATCH', gmailPath(), body),
    removeGmailSettings: (confirmReconnect) =>
      call<GmailSettingsView>('DELETE', `${gmailPath()}${confirmReconnect ? '?confirm_reconnect=true' : ''}`),
  }
}
