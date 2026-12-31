// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AccountsPage } from './accounts.js'

// [[CHN211]] group 7 (D8): Connect <label> in the header menu for each installed connector whose `connect` is `oauth`, and Reconnect on its `reauth_required` connections, both through `connections.authorize { connector }`, as Gmail's are.
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

const NOW = new Date('2026-12-02T12:00:00.000Z')
const ME = 'user-me'
const RW = ['connections:read', 'connections:write']
type Res<T> = { status: number; body: T | null; code?: string }
const ok = <T,>(body: T): Res<T> => ({ status: 200, body })
const conn = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  provider: 'microsoft',
  connector: 'outlook',
  account_id: `acct-${id}`,
  created_at: '2026-12-01T10:00:00.000Z',
  disconnected_at: null,
  owner_id: ME,
  identity_id: `i-${id}`,
  status: 'active',
  last_synced_at: null,
  last_error_code: null,
  ...over,
})
const OUTLOOK = { id: 'outlook', connect: 'oauth' }
const SANDBOX = { id: 'sandbox', connect: 'direct' }
const fakeApi = (
  over: {
    connections?: unknown[]
    connectors?: () => Promise<Res<unknown[]>>
    authorizeConnector?: (id: string) => Promise<Res<{ authorize_url: string; expires_at: string }>>
  } = {},
) => ({
  connections: vi.fn(async () => ok(over.connections ?? [])),
  disconnectedConnections: vi.fn(async () => ok([])),
  connectionPurges: vi.fn(async () => ok([])),
  identityAddress: vi.fn(async (id: string) => ok(`${id.slice(2)}@x.test`)),
  authorizeGmail: vi.fn(async () => ok({ authorize_url: 'https://accounts.google.test/consent', expires_at: 't' })),
  connectors: vi.fn(over.connectors ?? (async () => ok([OUTLOOK, SANDBOX]))),
  authorizeConnector: vi.fn(
    over.authorizeConnector ??
      (async () => ok({ authorize_url: 'https://login.microsoftonline.test/authorize?x=1', expires_at: 't' })),
  ),
})
const show = (api: ReturnType<typeof fakeApi>, scopes: string[] = RW) => {
  const navigate = vi.fn()
  render(
    <AccountsPage
      api={api as never}
      userId={ME}
      workspaceRole="member"
      scopes={scopes}
      now={() => NOW}
      navigate={navigate}
    />,
  )
  return navigate
}

/** [[UI1165]]: the header's Connect account menu holds Gmail and each connector; this opens it and chooses one by its label. */
const choose = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(await screen.findByRole('button', { name: 'Connect account' }))
  await user.click(await screen.findByRole('menuitem', { name }))
}

describe('Connect <connector> (D8)', () => {
  it('shows a button for an installed OAuth connector only, calls connections.authorize with the connector and navigates to the URL', async () => {
    const api = fakeApi()
    const navigate = show(api)
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Connect account' }))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Gmail', 'Outlook'])
    await userEvent.click(screen.getByRole('menuitem', { name: 'Outlook' }))
    expect(api.authorizeConnector).toHaveBeenCalledExactlyOnceWith('outlook')
    expect(api.authorizeGmail).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledExactlyOnceWith('https://login.microsoftonline.test/authorize?x=1'),
    )
  })

  it('Gmail’s Connect is unchanged beside it: it calls authorizeGmail and never the connector', async () => {
    const api = fakeApi()
    const navigate = show(api)
    await choose(userEvent.setup(), 'Gmail')
    expect(api.authorizeGmail).toHaveBeenCalledTimes(1)
    expect(api.authorizeConnector).not.toHaveBeenCalled()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('https://accounts.google.test/consent'))
  })

  it('a person without connections:write sees no Connect button of a connector, and the connector list is not even read', async () => {
    const api = fakeApi({ connections: [conn('amy', { status: 'reauth_required' })] })
    show(api, ['connections:read'])
    await screen.findByText('amy@x.test')
    expect(screen.queryByRole('button', { name: /^Connect/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Reconnect/ })).toBeNull()
    expect(api.connectors).not.toHaveBeenCalled()
  })

  it('no installed OAuth connector, or a connector list that cannot be read: no button and the page is otherwise as before', async () => {
    show(fakeApi({ connectors: async () => ok([SANDBOX]) }))
    await screen.findByText('No account connected yet')
    expect(screen.queryByRole('button', { name: /Connect account|Connect outlook|Connect sandbox/ })).toBeNull()
    cleanup()
    show(fakeApi({ connectors: async () => ({ status: 403, body: null, code: 'forbidden' }) }))
    await screen.findByText('No account connected yet')
    expect(screen.queryByRole('button', { name: /Connect account|Connect outlook|Connect Outlook/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Connect Gmail' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('an error answer shows as Gmail’s does (the code), and a later attempt clears it', async () => {
    let n = 0
    const api = fakeApi({
      authorizeConnector: async () =>
        ++n === 1
          ? { status: 422, body: null, code: 'settings_missing' }
          : ok({ authorize_url: 'https://login.microsoftonline.test/authorize', expires_at: 't' }),
    })
    const navigate = show(api)
    const user = userEvent.setup()
    await choose(user, 'Outlook')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not start connecting. Try again. (settings_missing)',
    )
    expect(navigate).not.toHaveBeenCalled()
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Connect account' }) as HTMLButtonElement).disabled).toBe(false),
    )
    await choose(user, 'Outlook')
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('501 provider_not_configured names the connector, not Gmail', async () => {
    const api = fakeApi({
      authorizeConnector: async () => ({ status: 501, body: null, code: 'provider_not_configured' }),
    })
    show(api)
    await choose(userEvent.setup(), 'Outlook')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Outlook is not set up yet. Ask the workspace owner to set it up.',
    )
  })

  it('a thrown call is the same sentence and leaves the button usable', async () => {
    const api = fakeApi({
      authorizeConnector: async () => {
        throw new Error('network')
      },
    })
    show(api)
    await choose(userEvent.setup(), 'Outlook')
    expect((await screen.findByRole('alert')).textContent).toBe('Could not start connecting. Try again.')
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Connect account' }) as HTMLButtonElement).disabled).toBe(false),
    )
  })
})

describe('Reconnect on a connector connection (D8)', () => {
  it('a reauth_required connection of an OAuth connector shows Reconnect, with the same call; Disconnect stays', async () => {
    const api = fakeApi({ connections: [conn('amy', { status: 'reauth_required' })] })
    const navigate = show(api)
    const reconnect = await screen.findByRole('button', { name: 'Reconnect: amy@x.test' })
    await userEvent.setup().click(reconnect)
    expect(api.authorizeConnector).toHaveBeenCalledExactlyOnceWith('outlook')
    expect(api.authorizeGmail).not.toHaveBeenCalled()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('https://login.microsoftonline.test/authorize?x=1'))
  })

  it('an active connection, another member’s connection and a direct connector’s connection offer no Reconnect', async () => {
    const api = fakeApi({
      connections: [
        conn('act', { status: 'active' }),
        conn('oth', { status: 'reauth_required', owner_id: 'someone' }),
        conn('dir', { status: 'reauth_required', connector: 'sandbox', provider: 'sandbox' }),
      ],
    })
    show(api)
    await screen.findByText('act@x.test')
    expect(screen.queryByRole('button', { name: /^Reconnect/ })).toBeNull()
  })

  it('Gmail’s Reconnect on a Gmail connection is unchanged and still calls authorizeGmail', async () => {
    const api = fakeApi({
      connections: [{ ...conn('gm', { status: 'reauth_required' }), provider: 'google', connector: null }],
    })
    show(api)
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Reconnect: gm@x.test' }))
    expect(api.authorizeGmail).toHaveBeenCalledTimes(1)
    expect(api.authorizeConnector).not.toHaveBeenCalled()
  })
})
