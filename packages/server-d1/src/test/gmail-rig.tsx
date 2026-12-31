// Test support for the Channels card and the channel setup view suites ([[UI828]], [[CHN749]]): the Gmail views the server answers, the real API client
// over a fake fetch, and the DOM helpers. Gmail is the `gmail` provider of the settings operations ([[API1147]]); each suite pins its own literal.
import axe from 'axe-core'
import { expect } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createApi } from '../app/session/api.js'
import type { GmailSettingsView, ProviderSettingsView } from '../app/session/types.js'
import { AccountsPage } from '../app/accounts/accounts.js'

/** `connector_settings.get|update|delete` for Gmail. */
export const GMAIL_PATH = '/meta/v1/connector-settings/gmail'
/** `connector_settings.list`: Gmail's entry first ([[API1147]]), then the kit providers' ([[UI1145]] D2). */
export const LIST_PATH = '/meta/v1/connector-settings'
export const ME = 'user-me'
export const RW = ['connections:read', 'connections:write']
export const REDIRECT = 'https://w.test/oauth/callback/google'
export const PUSH_URL = 'https://w.test/inbound/gmail'
export const SECRET = 'SECRET-CANARY-1'
export const PUSH = {
  topic_name: 'projects/p/topics/t',
  push_subscription: 'projects/p/subscriptions/s',
  push_service_account: 'push@p.iam.gserviceaccount.com',
}
export const NO_PUSH = { topic_name: null, push_subscription: null, push_service_account: null }
export const CLIENT = 'a.apps.googleusercontent.com'

/**
 * The suites describe Gmail's state by what the panel shows (plain values by name, a secret's set and usable, the status, the instance, the two URLs); this builds the entry
 * `connector_settings.get` answers for it ([[API1147]] D10), so each suite keeps saying what it means.
 */
export interface ViewState {
  source: 'deployment' | 'database'
  settings: {
    client_id: string | null
    topic_name: string | null
    push_subscription: string | null
    push_service_account: string | null
  }
  secrets: { client_secret: { set: boolean; usable: boolean } }
  status: { configured: boolean; push: boolean; problems: string[] }
  instance: { ready: boolean; missing: string[] }
  redirect_uri: string
  push_endpoint: string
  connections: number
  updated_at: string | null
  updated_by: string | null
}
const entryOf = (v: ViewState): GmailSettingsView => ({
  provider: 'gmail',
  connectors: ['gmail'],
  source: v.source,
  configured: v.status.configured,
  settings: [
    {
      name: 'client_id',
      secret: false,
      required: true,
      set: v.settings.client_id !== null,
      value: v.settings.client_id,
    },
    { name: 'client_secret', secret: true, required: true, set: v.secrets.client_secret.set, value: null },
    ...(['topic_name', 'push_subscription', 'push_service_account'] as const).map((name) => ({
      name,
      secret: false,
      required: false,
      set: v.settings[name] !== null,
      value: v.settings[name],
    })),
  ],
  redirect_uri: v.redirect_uri,
  updated_at: v.updated_at,
  updated_by: v.updated_by,
  gmail: {
    push: v.status.push,
    problems: v.status.problems,
    instance: v.instance,
    push_endpoint: v.push_endpoint,
    connections: v.connections,
    usable: { client_secret: v.secrets.client_secret.usable },
  },
})
const setupState: ViewState = {
  source: 'database',
  settings: { client_id: null, ...NO_PUSH },
  secrets: { client_secret: { set: false, usable: false } },
  status: { configured: false, push: false, problems: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] },
  instance: { ready: true, missing: [] },
  redirect_uri: REDIRECT,
  push_endpoint: PUSH_URL,
  connections: 0,
  updated_at: null,
  updated_by: null,
}
export const setupView = (over: Partial<ViewState> = {}): GmailSettingsView => entryOf({ ...setupState, ...over })
export const configuredView = (over: Partial<ViewState> = {}): GmailSettingsView =>
  setupView({
    settings: { client_id: CLIENT, ...NO_PUSH },
    secrets: { client_secret: { set: true, usable: true } },
    status: { configured: true, push: false, problems: [] },
    updated_at: '2026-12-01T10:00:00.000Z',
    updated_by: ME,
    ...over,
  })
export const deploymentView = (over: Partial<ViewState> = {}): GmailSettingsView =>
  configuredView({ source: 'deployment', updated_at: null, updated_by: null, ...over })
export const keysMissingView = (): GmailSettingsView =>
  setupView({ instance: { ready: false, missing: ['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET'] } })

export interface Reply {
  status: number
  body?: unknown
}
export const ok = (body: unknown): Reply => ({ status: 200, body })
export const refusal = (status: number, code: string, extra: Record<string, unknown> = {}): Reply => ({
  status,
  body: { error: { code, message: `server says ${code}`, ...extra } },
})
interface Call {
  method: string
  url: string
  body: any
}
export type Script = Reply | 'throw' | (() => Reply | Promise<Reply>)

/** The real client over a fake fetch. `gmail` answers the settings endpoint: one script per method, a list consumed in order (the last one repeats). */
export function rig(
  gmail: Partial<Record<'GET' | 'PATCH' | 'DELETE', Script | Script[]>> = { GET: ok(setupView()) },
  options: {
    connections?: () => unknown[]
    authorize?: Reply
    /** The kit providers `connector_settings.list` holds after Gmail's entry (read at each call, so a suite may change it). */
    kit?: () => ProviderSettingsView[]
    /** The list's whole answer, instead of Gmail's script and the kit entries. */
    list?: Script
    /** `connector_settings.get|update|delete` of a kit provider: the reply, or undefined for 404 not_found. */
    kitCall?: (method: string, id: string, body: any) => Reply | undefined | Promise<Reply | undefined>
    /** UI1165: the installed connectors `schema.get` answers (the page's Connect menu reads those that connect in the browser). */
    installed?: Array<{ id: string; connect: string }>
  } = {},
) {
  const calls: Call[] = []
  const queues = new Map<string, Script[]>(Object.entries(gmail).map(([m, s]) => [m, Array.isArray(s) ? [...s] : [s]]))
  const api = createApi({
    origin: 'https://w.test',
    getToken: async () => 't',
    fetch: (async (input: string, init: RequestInit = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ method, url: url.pathname + url.search, body })
      const reply = async (): Promise<Reply> => {
        if (url.pathname === GMAIL_PATH) {
          const queue = queues.get(method)!
          const script = queue.length > 1 ? queue.shift()! : queue[0]!
          if (script === 'throw') throw new Error('network')
          return typeof script === 'function' ? script() : script
        }
        // [[UI1145]] D2: the list holds Gmail's entry, answered by the same script as Gmail's own GET, then the kit providers.
        if (url.pathname === LIST_PATH) {
          if (options.list) {
            if (options.list === 'throw') throw new Error('network')
            return typeof options.list === 'function' ? options.list() : options.list
          }
          const queue = queues.get('GET')!
          const script = queue.length > 1 ? queue.shift()! : queue[0]!
          if (script === 'throw') throw new Error('network')
          const answer = typeof script === 'function' ? await script() : script
          if (answer.status !== 200) return answer
          return ok({ data: [answer.body, ...(options.kit?.() ?? [])] })
        }
        if (url.pathname.startsWith(`${LIST_PATH}/`)) {
          const id = decodeURIComponent(url.pathname.slice(LIST_PATH.length + 1))
          return (await options.kitCall?.(method, id, body)) ?? refusal(404, 'not_found')
        }
        if (url.pathname === '/meta/v1/schema') return ok({ connectors: options.installed ?? [] })
        if (url.pathname === '/meta/v1/connections/authorize')
          return options.authorize ?? refusal(501, 'provider_not_configured')
        if (url.pathname === '/meta/v1/connections')
          return ok({
            data: url.searchParams.get('state') === 'disconnected' ? [] : (options.connections?.() ?? []),
            next_cursor: null,
          })
        if (url.pathname === '/meta/v1/connection-purges') return ok({ data: [], next_cursor: null })
        if (method === 'DELETE') return { status: 204 }
        return ok({ value: 'amy@x.test' })
      }
      const r = await reply()
      return new Response(r.status === 204 ? null : JSON.stringify(r.body), { status: r.status })
    }) as unknown as typeof fetch,
  })
  // The list is Gmail's read on the list page, so it counts with Gmail's own calls.
  const gmailCalls = () => calls.filter((c) => c.url.startsWith(GMAIL_PATH) || c.url === LIST_PATH)
  const writes = () => gmailCalls().filter((c) => c.method !== 'GET')
  return { api, calls, gmailCalls, writes }
}
export const show = (r: ReturnType<typeof rig>, role = 'owner', scopes = RW) =>
  render(<AccountsPage api={r.api} userId={ME} workspaceRole={role} scopes={scopes} navigate={() => {}} />)

export const panel = () => screen.findByRole('region', { name: 'Gmail' })
export const field = (name: string) => screen.getByLabelText(name, { exact: true }) as HTMLInputElement
export const queryField = (name: string) => screen.queryByLabelText(name, { exact: true }) as HTMLInputElement | null
export const button = (name: string) => screen.getByRole('button', { name })
export const queryButton = (name: string) => screen.queryByRole('button', { name })
export const errorOf = (input: HTMLInputElement) =>
  (input.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ')
export const pushGroup = () => screen.getByText('Push (optional)').closest('details') as HTMLDetailsElement
export const type = async (input: HTMLInputElement, text: string) => {
  const user = userEvent.setup()
  await user.clear(input)
  if (text) await user.type(input, text)
}
export const click = (name: string) => userEvent.setup().click(button(name))
export const dialog = () => screen.findByRole('alertdialog')
export const noDialog = () => waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
export const inDialog = async (name: string) =>
  userEvent.setup().click(within(await dialog()).getByRole('button', { name }))
export const noViolations = async () => {
  const results = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } })
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}
export const settle = () => new Promise((r) => setTimeout(r, 20))
/** The whole document as markup, and every input's current value. */
export const everythingRendered = () =>
  [document.documentElement.outerHTML, ...[...document.querySelectorAll('input')].map((i) => i.value)].join('\n')

export const connection = (id: string) => ({
  id,
  provider: 'google',
  account_id: `sub-${id}`,
  created_at: '2026-11-01T10:00:00.000Z',
  disconnected_at: null,
  owner_id: ME,
  identity_id: `i-${id}`,
  status: 'active',
  last_synced_at: null,
  last_error_code: null,
})

/** A Radix modal hides the rest of the page; happy-dom's axe flags the controls behind it, so they are left out (writing-tests §7). */
export async function noViolationsInDialog() {
  const results = await axe.run(
    { include: [document.body], exclude: [['[data-aria-hidden]']] },
    { rules: { 'color-contrast': { enabled: false } } },
  )
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}

/** [[UI1145]]: one kit provider's entry as `connector_settings.list` and `.get` answer it. */
export interface KitSetting {
  name: string
  secret?: boolean
  required?: boolean
  set?: boolean
  value?: string | null
}
export const kitEntry = (
  provider: string,
  connectors: string[],
  settings: KitSetting[],
  over: Partial<ProviderSettingsView> = {},
): ProviderSettingsView => {
  const full = settings.map((s) => ({
    name: s.name,
    secret: s.secret ?? false,
    required: s.required ?? true,
    set: s.set ?? false,
    value: s.secret ? null : (s.value ?? null),
  }))
  return {
    provider,
    connectors,
    source: 'database',
    settings: full,
    configured: full.filter((s) => s.required).every((s) => s.set),
    redirect_uri: null,
    updated_at: full.some((s) => s.set) ? '2026-12-01T10:00:00.000Z' : null,
    updated_by: full.some((s) => s.set) ? ME : null,
    ...over,
  }
}
export const ZERNIO = (set: { api_key?: boolean; webhook_secret?: boolean } = {}) =>
  kitEntry(
    'zernio',
    ['zernio-dms'],
    [
      { name: 'api_key', secret: true, set: set.api_key ?? false },
      { name: 'webhook_secret', secret: true, set: set.webhook_secret ?? false },
    ],
  )
export const MICROSOFT_URI = 'https://w.test/connectors/microsoft/oauth/callback'
export const MICROSOFT = (set: { client_id?: string; client_secret?: boolean; tenant?: string } = {}) =>
  kitEntry(
    'microsoft',
    ['outlook'],
    [
      { name: 'client_id', set: set.client_id !== undefined, value: set.client_id ?? null },
      { name: 'client_secret', secret: true, set: set.client_secret ?? false },
      { name: 'tenant', required: false, set: set.tenant !== undefined, value: set.tenant ?? null },
    ],
    { redirect_uri: MICROSOFT_URI },
  )
