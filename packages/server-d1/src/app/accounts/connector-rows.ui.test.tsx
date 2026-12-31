// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AccountsPage } from './accounts.js'

// [[CHN1072]] group 8 (1072.7, D22): a connector connection's row on the Connected accounts page. It names its channel in words (UI1165 D7). [[CHN1178]] (D1, D8): its menu is the one rule Gmail's follows, from what the connection can do.
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

const ME = 'user-me'
const RW = ['connections:read', 'connections:write']
type Res<T> = { status: number; body: T | null; code?: string }
const ok = <T,>(body: T): Res<T> => ({ status: 200, body })
const conn = (id: string, over: Record<string, unknown> = {}) => ({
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
  ...over,
})
const dm = (id: string, over: Record<string, unknown> = {}) =>
  conn(id, { provider: 'zernio', connector: 'zernio-dms', capabilities: ['capture', 'send'], ...over })
const CONNECTORS = [
  { id: 'zernio-dms', connect: 'direct', syncable: true },
  { id: 'outlook', connect: 'oauth', syncable: true },
  { id: 'acme-mail', connect: 'oauth', syncable: false },
]
const fakeApi = (live: unknown[], connectors: unknown[] = CONNECTORS) => ({
  connectors: vi.fn(async () => ok(connectors)),
  connections: vi.fn(async () => ok(live)),
  disconnectedConnections: vi.fn(async () => ok([])),
  connectionPurges: vi.fn(async () => ok([])),
  identityAddress: vi.fn(async (id: string) => ok(`${id.slice(2)}@x.test`)),
  authorizeGmail: vi.fn(),
  syncConnection: vi.fn(async () => ({ status: 202, body: { requested_at: 't' } })),
  deleteConnection: vi.fn(async () => ({ status: 204, body: null })),
  purgeConnection: vi.fn(async () => ({ status: 202, body: { id: 'p1' } })),
  connection: vi.fn(),
  updateConnection: vi.fn(),
})
const show = (api: ReturnType<typeof fakeApi>, role = 'member') =>
  render(<AccountsPage api={api as never} userId={ME} workspaceRole={role} scopes={RW} />)
const outlook = (id: string, over: Record<string, unknown> = {}) =>
  conn(id, { provider: 'microsoft', connector: 'outlook', capabilities: ['capture', 'send'], ...over })
const rowOf = (address: string) => screen.getByText(address).closest('li') as HTMLElement
const menuLabels = async (address: string) => {
  const user = userEvent.setup()
  await user.click(within(rowOf(address)).getByRole('button', { name: `Actions: ${address}` }))
  const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  return items
}
const choose = async (address: string, item: string) => {
  const user = userEvent.setup()
  await user.click(within(rowOf(address)).getByRole('button', { name: `Actions: ${address}` }))
  await user.click(await screen.findByRole('menuitem', { name: item }))
  return user
}

describe('CHN1072 group 8: a connector connection’s row', () => {
  it('shows its channel label (UI1165 D7), then Gmail’s sync line, Syncing… included (CHN1178 D6)', async () => {
    show(fakeApi([dm('amy'), dm('bo', { last_synced_at: '2026-11-01T10:00:00.000Z', syncing: true })]))
    await screen.findByText('amy@x.test')
    const row = within(rowOf('amy@x.test'))
    expect(row.getByText('WhatsApp (Zernio)')).toBeTruthy()
    expect(row.queryByText(/^Connector /)).toBeNull()
    expect(row.queryByText(/^Provider /)).toBeNull()
    expect(row.getByText('Not synced yet')).toBeTruthy()
    expect(within(rowOf('bo@x.test')).getByText(/^Last synced /)).toBeTruthy()
    expect(within(rowOf('bo@x.test')).getByText('Syncing…')).toBeTruthy()
  })

  it('shows the recorded failure in words, with its code', async () => {
    show(fakeApi([dm('amy', { last_error_code: 'zernio_unreachable' })]))
    await screen.findByText('amy@x.test')
    expect(within(rowOf('amy@x.test')).getByText(/^Zernio is not answering\..*\(zernio_unreachable\)$/)).toBeTruthy()
  })

  it('a syncable connector row offers Sync now: Settings, Sync now, Disconnect, Remove (CHN1178 D8)', async () => {
    show(fakeApi([dm('amy')]))
    await screen.findByText('amy@x.test')
    await waitFor(async () =>
      expect(await menuLabels('amy@x.test')).toEqual(['Settings', 'Sync now', 'Disconnect', 'Remove mailbox and mail']),
    )
  })

  it('a connector that declares no sync offers no Sync now (read once the list of connectors has arrived)', async () => {
    show(fakeApi([conn('amy', { provider: 'acme', connector: 'acme-mail' }), outlook('ola')]))
    await screen.findByText('amy@x.test')
    await waitFor(async () => expect(await menuLabels('ola@x.test')).toContain('Sync now'))
    expect(await menuLabels('amy@x.test')).toEqual(['Settings', 'Disconnect', 'Remove mailbox and mail'])
  })

  it('a direct connector row that needs attention offers no Reconnect (D9) and reads Needs attention (D10)', async () => {
    show(fakeApi([dm('amy', { status: 'reauth_required' })]))
    await screen.findByText('amy@x.test')
    expect(screen.queryByRole('button', { name: /^Reconnect/ })).toBeNull()
    expect(await menuLabels('amy@x.test')).toEqual(['Settings', 'Disconnect', 'Remove mailbox and mail'])
    expect(within(rowOf('amy@x.test')).getByText('Needs attention')).toBeTruthy()
  })

  it('an Outlook row that needs reconnecting offers Reconnect and reads Needs reconnect, as a Gmail row does', async () => {
    show(fakeApi([outlook('amy', { status: 'reauth_required' }), conn('gus', { status: 'reauth_required' })]))
    await screen.findByText('amy@x.test')
    await waitFor(() => expect(within(rowOf('amy@x.test')).getByRole('button', { name: /^Reconnect/ })).toBeTruthy())
    expect(within(rowOf('amy@x.test')).getByText('Needs reconnect')).toBeTruthy()
    expect(within(rowOf('gus@x.test')).getByText('Needs reconnect')).toBeTruthy()
  })

  it('the same rule: a Gmail row and an Outlook row in the same state have the same labels in the same order', async () => {
    for (const status of ['active', 'reauth_required']) {
      cleanup()
      show(fakeApi([outlook('amy', { status }), conn('gus', { status })]))
      await screen.findByText('amy@x.test')
      await waitFor(async () => {
        expect(await menuLabels('amy@x.test')).toEqual(await menuLabels('gus@x.test'))
      })
    }
  })

  it('Sync now on a connector row calls connections.sync for that id and shows the note on that row only', async () => {
    const api = fakeApi([outlook('amy'), outlook('bob')])
    show(api)
    await screen.findByText('amy@x.test')
    await waitFor(async () => expect(await menuLabels('amy@x.test')).toContain('Sync now'))
    await choose('amy@x.test', 'Sync now')
    await waitFor(() => expect(api.syncConnection).toHaveBeenCalledExactlyOnceWith('amy'))
    await waitFor(() =>
      expect(within(rowOf('amy@x.test')).getByText('Sync requested. New mail appears shortly.')).toBeTruthy(),
    )
    expect(within(rowOf('bob@x.test')).queryByText(/Sync requested/)).toBeNull()
  })

  it('a 409 on Sync now reads the list again', async () => {
    const api = fakeApi([outlook('amy')])
    api.syncConnection.mockResolvedValue({ status: 409, body: null, code: 'connection_inactive' } as never)
    show(api)
    await screen.findByText('amy@x.test')
    await waitFor(async () => expect(await menuLabels('amy@x.test')).toContain('Sync now'))
    await choose('amy@x.test', 'Sync now')
    await waitFor(() => expect(api.connections.mock.calls.length).toBeGreaterThan(1))
  })

  it('Settings in a connector row menu is a link to the connection settings view; a reader gets it alone', async () => {
    show(fakeApi([dm('amy')]))
    await screen.findByText('amy@x.test')
    await userEvent.setup().click(within(rowOf('amy@x.test')).getByRole('button', { name: 'Actions: amy@x.test' }))
    const item = await screen.findByRole('menuitem', { name: 'Settings' })
    expect(item.tagName).toBe('A')
    expect(item.getAttribute('href')).toBe('/app/accounts?connection=amy')
    cleanup()
    render(
      <AccountsPage
        api={fakeApi([dm('amy')]) as never}
        userId={ME}
        workspaceRole="member"
        scopes={['connections:read']}
      />,
    )
    await screen.findByText('amy@x.test')
    expect(await menuLabels('amy@x.test')).toEqual(['Settings'])
  })

  it('Disconnect runs the existing dialog and deletes the connection', async () => {
    const api = fakeApi([dm('amy')])
    show(api)
    await screen.findByText('amy@x.test')
    const user = await choose('amy@x.test', 'Disconnect')
    const dialog = await screen.findByRole('alertdialog', { name: 'Disconnect amy@x.test?' })
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(api.deleteConnection).toHaveBeenCalledExactlyOnceWith('amy'))
  })

  it('Remove mailbox and mail runs the existing dialog: typing the address confirms the purge', async () => {
    const api = fakeApi([dm('amy')])
    show(api)
    await screen.findByText('amy@x.test')
    const user = await choose('amy@x.test', 'Remove mailbox and mail')
    const dialog = await screen.findByRole('alertdialog')
    await user.type(within(dialog).getByRole('textbox'), 'amy@x.test')
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(api.purgeConnection).toHaveBeenCalledExactlyOnceWith('amy', 'amy@x.test'))
  })

  it('a page with Gmail and connector rows keeps the Gmail row’s menu and carries the Gmail label and no connector line on it', async () => {
    show(fakeApi([conn('gus'), dm('amy')]))
    await screen.findByText('amy@x.test')
    expect(await menuLabels('gus@x.test')).toEqual(['Settings', 'Sync now', 'Disconnect', 'Remove mailbox and mail'])
    expect(within(rowOf('gus@x.test')).getByText('Gmail')).toBeTruthy()
    expect(within(rowOf('gus@x.test')).queryByText(/^Connector /)).toBeNull()
    expect(within(rowOf('gus@x.test')).queryByText(/^Provider /)).toBeNull()
  })
})
