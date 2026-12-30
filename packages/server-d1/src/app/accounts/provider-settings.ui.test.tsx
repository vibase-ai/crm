// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AccountsPage } from './accounts.js'

// [[CHN1125]] group 7 ([[CHN213]] D12), [[API1146]] D11: the list is the operation's entries, `redirect_uri` null when there is none. The owner's form per kit provider with settings, on the accounts page, over a fake Api. A secret is write-only; Save sends what was typed; Remove sends DELETE.
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

const ME = 'user-me'
const RW = ['connections:read', 'connections:write']
type Res<T> = { status: number; body: T | null; code?: string; message?: string }
const ok = <T,>(body: T): Res<T> => ({ status: 200, body })

const view = (over: { api_key?: boolean; region?: string | null } = {}) => ({
  provider: 'acme',
  connectors: ['acme-dms'],
  source: 'database',
  redirect_uri: null,
  configured: Boolean(over.api_key),
  updated_at: null,
  updated_by: null,
  settings: [
    { name: 'api_key', secret: true, required: true, set: over.api_key ?? false, value: null },
    { name: 'region', secret: false, required: true, set: over.region != null, value: over.region ?? null },
  ],
})
const GMAIL_VIEW = {
  connector: 'gmail',
  source: 'none',
  settings: { client_id: null, topic_name: null, push_subscription: null, push_service_account: null },
  secrets: { client_secret: { set: false, usable: false } },
  status: { configured: false, push: false, problems: [] },
  instance: { ready: true, missing: [] },
  redirect_uri: 'https://x.test/cb',
  push_endpoint: 'https://x.test/push',
  connections: 0,
  updated_at: null,
  updated_by: null,
}
const fakeApi = (
  over: {
    index?: () => Promise<Res<unknown[]>>
    save?: (provider: string, body: unknown) => Promise<Res<unknown>>
    remove?: (provider: string) => Promise<Res<unknown>>
  } = {},
) => ({
  connections: vi.fn(async () => ok([])),
  disconnectedConnections: vi.fn(async () => ok([])),
  connectionPurges: vi.fn(async () => ok([])),
  identityAddress: vi.fn(),
  authorizeGmail: vi.fn(),
  authorizeConnector: vi.fn(),
  connectors: vi.fn(async () => ok([])),
  syncConnection: vi.fn(),
  gmailSettings: vi.fn(async () => ok(GMAIL_VIEW)),
  saveGmailSettings: vi.fn(),
  removeGmailSettings: vi.fn(),
  providerSettings: vi.fn(over.index ?? (async () => ok([view({ region: 'eu' })]))),
  saveProviderSettings: vi.fn(over.save ?? (async () => ok(view({ api_key: true, region: 'us' })))),
  removeProviderSettings: vi.fn(over.remove ?? (async () => ok(view()))),
})
const show = (api: ReturnType<typeof fakeApi>, workspaceRole = 'owner') =>
  render(<AccountsPage api={api as never} userId={ME} workspaceRole={workspaceRole} scopes={RW} />)

describe('the provider settings form (D12)', () => {
  it('shows one form per indexed provider: a secret as set or not set and never filled, a plain value filled', async () => {
    show(fakeApi())
    const form = await screen.findByRole('group', { name: 'acme settings' })
    expect((within(form).getByLabelText('region') as HTMLInputElement).value).toBe('eu')
    const secret = within(form).getByLabelText('api_key')
    expect((secret as HTMLInputElement).value).toBe('')
    expect(secret.getAttribute('type')).toBe('password')
    expect(within(form).getByText('Not set')).not.toBeNull()
    expect(within(form).getByText(/acme-dms/)).not.toBeNull()
  })

  it('a secret that is set says so, with its field still empty', async () => {
    show(fakeApi({ index: async () => ok([view({ api_key: true, region: 'eu' })]) }))
    const form = await screen.findByRole('group', { name: 'acme settings' })
    expect(within(form).getByText('Set')).not.toBeNull()
    expect((within(form).getByLabelText('api_key') as HTMLInputElement).value).toBe('')
  })

  it('Save sends the plain settings and only the secrets that were typed, then shows the new state and clears the typed secret', async () => {
    const api = fakeApi()
    show(api)
    const user = userEvent.setup()
    const form = await screen.findByRole('group', { name: 'acme settings' })
    await user.clear(within(form).getByLabelText('region'))
    await user.type(within(form).getByLabelText('region'), 'us')
    await user.click(within(form).getByRole('button', { name: 'Save acme' }))
    expect(api.saveProviderSettings).toHaveBeenLastCalledWith('acme', { settings: { region: 'us' }, secrets: {} })
    await user.type(within(form).getByLabelText('api_key'), 'sk-typed')
    await user.click(within(form).getByRole('button', { name: 'Save acme' }))
    await waitFor(() =>
      expect(api.saveProviderSettings).toHaveBeenLastCalledWith('acme', {
        settings: { region: 'us' },
        secrets: { api_key: 'sk-typed' },
      }),
    )
    await waitFor(() => expect((within(form).getByLabelText('api_key') as HTMLInputElement).value).toBe(''))
    expect(within(form).getByText('Set')).not.toBeNull()
    expect(document.body.textContent).not.toContain('sk-typed')
  })

  it('Remove asks first, naming the provider; cancel sends nothing, confirm sends DELETE and shows the cleared state', async () => {
    const api = fakeApi({ index: async () => ok([view({ api_key: true, region: 'eu' })]) })
    show(api)
    const user = userEvent.setup()
    const form = await screen.findByRole('group', { name: 'acme settings' })
    await user.click(within(form).getByRole('button', { name: 'Remove acme' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('acme')
    expect(dialog.textContent).toContain('stop working until')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(api.removeProviderSettings).not.toHaveBeenCalled()
    await user.click(within(form).getByRole('button', { name: 'Remove acme' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove' }))
    expect(api.removeProviderSettings).toHaveBeenCalledExactlyOnceWith('acme')
    await waitFor(() => expect(within(form).getByText('Not set')).not.toBeNull())
    expect((within(form).getByLabelText('region') as HTMLInputElement).value).toBe('')
  })

  it('no Remove is offered when nothing is set', async () => {
    show(fakeApi({ index: async () => ok([view()]) }))
    const form = await screen.findByRole('group', { name: 'acme settings' })
    expect(within(form).queryByRole('button', { name: 'Remove acme' })).toBeNull()
  })

  it('a 4xx shows its message, and keeps what was typed', async () => {
    const api = fakeApi({
      save: async () => ({
        status: 400,
        body: null,
        code: 'validation_error',
        message: 'invalid connector settings: region',
      }),
    })
    show(api)
    const user = userEvent.setup()
    const form = await screen.findByRole('group', { name: 'acme settings' })
    await user.type(within(form).getByLabelText('api_key'), 'sk-typed')
    await user.click(within(form).getByRole('button', { name: 'Save acme' }))
    expect((await within(form).findByRole('alert')).textContent).toContain('invalid connector settings: region')
    expect((within(form).getByLabelText('api_key') as HTMLInputElement).value).toBe('sk-typed')
  })

  it('an unreadable index shows its state with Retry; no providers shows nothing; the rest of the page stays', async () => {
    const api = fakeApi({ index: async () => ({ status: 500, body: null }) })
    show(api)
    expect(await screen.findByText(/settings could not be read/i)).not.toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry provider settings' }))
    expect(api.providerSettings).toHaveBeenCalledTimes(2)
    cleanup()
    show(fakeApi({ index: async () => ok([]) }))
    await waitFor(() => expect(screen.getByText('Connected accounts')).not.toBeNull())
    expect(screen.queryByRole('group', { name: /settings$/ })).toBeNull()
  })

  it('a non-owner sees no form and the index is never requested', async () => {
    const api = fakeApi()
    show(api, 'member')
    await waitFor(() => expect(api.connections).toHaveBeenCalled())
    expect(api.providerSettings).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'acme settings' })).toBeNull()
  })

  it('Gmail’s own panel is untouched beside it', async () => {
    const api = fakeApi()
    show(api)
    await screen.findByRole('group', { name: 'acme settings' })
    expect(api.gmailSettings).toHaveBeenCalled()
  })
})

// [[CHN1131]] group 5 ([[CHN211]] D12): a provider whose connector connects through the browser shows the redirect URI to register, with a copy button as Gmail's panel does; a provider without one shows none.
describe('the redirect URI line (CHN211 D12)', () => {
  const URI = 'https://crm.example.test/connectors/microsoft/oauth/callback'
  const oauthView = () => ({
    provider: 'microsoft',
    connectors: ['outlook'],
    configured: false,
    updated_at: null,
    updated_by: null,
    redirect_uri: URI,
    settings: [
      { name: 'client_id', secret: false, required: true, set: false, value: null },
      { name: 'client_secret', secret: true, required: true, set: false, value: null },
    ],
  })
  it('shows the URI and a copy button for a provider that carries one', async () => {
    show(fakeApi({ index: async () => ok([oauthView()]) }))
    const form = await screen.findByRole('group', { name: 'microsoft settings' })
    expect(within(form).getByText(URI)).not.toBeNull()
    expect(within(form).getByRole('button', { name: 'Copy redirect URI' })).not.toBeNull()
  })
  it('shows neither for a provider with no redirect_uri, even beside one that has it', async () => {
    show(fakeApi({ index: async () => ok([view({ region: 'eu' }), oauthView()]) }))
    const acme = await screen.findByRole('group', { name: 'acme settings' })
    expect(within(acme).queryByRole('button', { name: 'Copy redirect URI' })).toBeNull()
    expect(within(acme).queryByText(/connectors\/.*oauth\/callback/)).toBeNull()
    expect(
      within(await screen.findByRole('group', { name: 'microsoft settings' })).getAllByRole('button', {
        name: 'Copy redirect URI',
      }),
    ).toHaveLength(1)
  })
})
