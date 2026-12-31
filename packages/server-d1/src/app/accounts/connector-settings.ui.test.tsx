// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AccountsPage } from './accounts.js'

// [[CHN1178]] groups 6 and 7 (D10, D12): the settings view's sections follow what the connection's capture honours, and its badge uses the row's words.
const CID = '0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee'
const ME = 'user-me'
const RW = ['connections:read', 'connections:write']
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', `/app/accounts?connection=${CID}`))

type Res<T> = { status: number; body: T | null }
const ok = <T,>(body: T): Res<T> => ({ status: 200, body })
const record = (over: Record<string, unknown> = {}) => ({
  id: CID,
  owner_id: ME,
  identity_id: 'i-1',
  status: 'active',
  provider: 'microsoft',
  connector: 'outlook',
  capabilities: ['capture', 'send'],
  capture_labels: [],
  blocked_senders: [],
  exclude_group_addresses: true,
  exclude_personal_domains: true,
  contact_creation: 'sent',
  last_synced_at: null,
  last_error_code: null,
  ...over,
})
const google = (over: Record<string, unknown> = {}) =>
  record({
    provider: 'google',
    connector: null,
    capabilities: ['capture'],
    capture_labels: ['INBOX', 'SENT'],
    granted_scopes: [],
    ...over,
  })
const fakeApi = (rec: Record<string, unknown>) => ({
  connection: vi.fn(async () => ok(rec)),
  identity: vi.fn(async () => ok({ value: 'ann@contoso.com', kind: 'email' })),
  updateConnection: vi.fn(async (_id: string, _body: unknown) => ok(rec)),
  connectors: vi.fn(async () =>
    ok([
      { id: 'outlook', connect: 'oauth', syncable: true },
      { id: 'zernio-dms', connect: 'direct', syncable: true },
    ]),
  ),
  identityAddress: vi.fn(),
  connections: vi.fn(),
  deleteConnection: vi.fn(),
  syncConnection: vi.fn(),
  authorizeGmail: vi.fn(),
})
const show = (api: ReturnType<typeof fakeApi>, scopes: string[] = RW) =>
  render(<AccountsPage api={api as never} userId={ME} workspaceRole="member" scopes={scopes} navigate={vi.fn()} />)
const title = () => screen.findByRole('heading', { level: 1, name: 'ann@contoso.com' })

describe('CHN1178 group 7: the settings view’s sections', () => {
  it('an Outlook owner sees no Labels section, and Blocked senders, Filters and Contacts with no Gmail word', async () => {
    show(fakeApi(record()))
    await title()
    expect(screen.queryByRole('region', { name: 'Labels' })).toBeNull()
    expect(screen.queryByText('Other labels')).toBeNull()
    for (const name of ['Blocked senders', 'Filters', 'Contacts', 'Address'])
      expect(screen.getByRole('region', { name })).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/Gmail/)
    expect(document.body.textContent).not.toMatch(/Calendar/)
  })

  it('a read-only view of an Outlook connection has no Labels either', async () => {
    show(fakeApi(record({ owner_id: 'someone-else' })))
    await title()
    expect(screen.queryByRole('region', { name: 'Labels' })).toBeNull()
    expect(screen.getByRole('region', { name: 'Blocked senders' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Filters' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Contacts' })).toBeTruthy()
  })

  it('a Google connection keeps Labels and Calendar, in the editor and read-only', async () => {
    show(fakeApi(google()))
    await title()
    expect(screen.getByRole('region', { name: 'Labels' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Calendar' })).toBeTruthy()
    cleanup()
    show(fakeApi(google({ owner_id: 'someone-else' })))
    await title()
    expect(screen.getByRole('region', { name: 'Labels' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Calendar' })).toBeTruthy()
  })

  it('a connection without capture shows none of the capture sections, editable or read-only', async () => {
    show(fakeApi(record({ capabilities: ['send'] })))
    await title()
    for (const name of ['Blocked senders', 'Filters', 'Contacts', 'Labels'])
      expect(screen.queryByRole('region', { name })).toBeNull()
    cleanup()
    show(fakeApi(record({ capabilities: ['send'], owner_id: 'someone-else' })))
    await title()
    for (const name of ['Blocked senders', 'Filters', 'Contacts', 'Labels'])
      expect(screen.queryByRole('region', { name })).toBeNull()
  })

  it('Save on an Outlook connection sends no capture_labels', async () => {
    const api = fakeApi(record())
    show(api)
    await title()
    const user = userEvent.setup()
    await user.click(screen.getByRole('switch', { name: 'Leave out mail from group addresses' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateConnection).toHaveBeenCalledOnce())
    expect(api.updateConnection.mock.calls[0]![1]).toEqual({ exclude_group_addresses: false })
  })
})

describe('CHN1178 group 6: the settings view’s badge uses the row’s words (D10)', () => {
  it('Needs reconnect for an Outlook connection (Reconnect is offered), Needs attention for a direct connector, Needs reconnect for Gmail', async () => {
    show(fakeApi(record({ status: 'reauth_required' })))
    await title()
    expect(screen.getByText('Needs reconnect')).toBeTruthy()
    cleanup()
    show(fakeApi(record({ status: 'reauth_required', provider: 'zernio', connector: 'zernio-dms' })))
    await title()
    expect(screen.getByText('Needs attention')).toBeTruthy()
    cleanup()
    show(fakeApi(google({ status: 'reauth_required' })))
    await title()
    expect(screen.getByText('Needs reconnect')).toBeTruthy()
  })
})
