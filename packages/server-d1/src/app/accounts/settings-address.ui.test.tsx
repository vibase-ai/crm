// @vitest-environment happy-dom
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AccountsPage } from './accounts.js'

// [[CHN1163]] group 6 (D29, 1163.5): the owner of a connector connection addressed by email corrects its address in the settings view the connection already has, saved by the form's own Save through connections.update.
const CID = '0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee'
const ME = 'user-me'
const RW = ['connections:read', 'connections:write']
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', `/app/accounts?connection=${CID}`))

type Res<T> = { status: number; body: T | null; code?: string; message?: string }
const ok = <T,>(body: T): Res<T> => ({ status: 200, body })
const outlook = (over: Record<string, unknown> = {}) => ({
  id: CID,
  owner_id: ME,
  identity_id: 'i-1',
  status: 'active',
  provider: 'microsoft',
  connector: 'outlook',
  capture_labels: [],
  blocked_senders: [],
  exclude_group_addresses: true,
  exclude_personal_domains: true,
  contact_creation: 'sent',
  last_synced_at: null,
  last_error_code: null,
  ...over,
})
const google = () => outlook({ provider: 'google', connector: null, capture_labels: ['INBOX', 'SENT'] })
const fakeApi = (
  over: {
    connection?: () => Promise<Res<unknown>>
    identity?: (id: string) => Promise<Res<{ value: string; kind: string }>>
    updateConnection?: (id: string, body: unknown) => Promise<Res<unknown>>
  } = {},
) => ({
  connection: vi.fn(over.connection ?? (async () => ok(outlook()))),
  identity: vi.fn(over.identity ?? (async () => ok({ value: 'outlook_abc@outlook.com', kind: 'email' }))),
  updateConnection: vi.fn(over.updateConnection ?? (async () => ok(outlook()))),
  identityAddress: vi.fn(),
  connections: vi.fn(),
  deleteConnection: vi.fn(),
  syncConnection: vi.fn(),
  authorizeGmail: vi.fn(),
})
const show = (api: ReturnType<typeof fakeApi>, scopes: string[] = RW) =>
  render(<AccountsPage api={api as never} userId={ME} workspaceRole="member" scopes={scopes} navigate={vi.fn()} />)
const FIELD = 'Email address'
const field = () => screen.getByRole('textbox', { name: FIELD }) as HTMLInputElement
const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
const heading = (name: string) => screen.findByRole('heading', { level: 1, name })

describe('the address field (group 6)', () => {
  it('renders for the owner of an Outlook connection, prefilled with the current address, with a help line saying why', async () => {
    show(fakeApi())
    await heading('outlook_abc@outlook.com')
    expect(field().value).toBe('outlook_abc@outlook.com')
    expect(screen.getByText(/Microsoft does not report/)).toBeTruthy()
    expect(save().disabled).toBe(true)
  })

  it('renders on a second email connector too', async () => {
    show(fakeApi({ connection: async () => ok(outlook({ provider: 'mailfix', connector: 'mailfix' })) }))
    await heading('outlook_abc@outlook.com')
    expect(field().value).toBe('outlook_abc@outlook.com')
  })

  it('is absent for a Google connection, a phone-addressed connection and a non-owner, who sees the address as text', async () => {
    show(fakeApi({ connection: async () => ok(google()) }))
    await heading('outlook_abc@outlook.com')
    expect(screen.queryByRole('textbox', { name: FIELD })).toBeNull()
    cleanup()
    show(fakeApi({ identity: async () => ok({ value: '+15551234567', kind: 'phone' }) }))
    await heading('+15551234567')
    expect(screen.queryByRole('textbox', { name: FIELD })).toBeNull()
    cleanup()
    show(fakeApi({ connection: async () => ok(outlook({ owner_id: 'someone-else' })) }))
    await heading('outlook_abc@outlook.com')
    expect(screen.queryByRole('textbox')).toBeNull()
    cleanup()
    show(fakeApi(), ['connections:read'])
    await heading('outlook_abc@outlook.com')
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('an Outlook connection never shows the Gmail name: a failed identity read says the address could not be read', async () => {
    show(fakeApi({ identity: async () => ({ status: 403, body: null }) }))
    const h = await screen.findByRole('heading', { level: 1, name: /could not be read/ })
    expect(h.textContent).not.toMatch(/Gmail/)
    expect(h.textContent).toMatch(/could not be read/)
    expect(screen.queryByRole('textbox', { name: FIELD })).toBeNull()
  })

  it('reads only connections.get and identities.get, then saves through connections.update: no other call', async () => {
    const api = fakeApi()
    show(api)
    await heading('outlook_abc@outlook.com')
    await userEvent.setup().type(field(), 'x')
    await userEvent.setup().click(save())
    await waitFor(() => expect(api.updateConnection).toHaveBeenCalled())
    expect(api.connection).toHaveBeenCalledExactlyOnceWith(CID)
    expect(api.identity).toHaveBeenCalledWith('i-1')
    expect(api.identityAddress).not.toHaveBeenCalled()
    expect(api.connections).not.toHaveBeenCalled()
  })
})

describe('Save (group 6)', () => {
  const retype = async (user: ReturnType<typeof userEvent.setup>, value: string) => {
    await user.clear(field())
    await user.type(field(), value)
  }

  it('sends address alone when only it changed, with another setting when both did, and never when it did not', async () => {
    const api = fakeApi()
    show(api)
    await heading('outlook_abc@outlook.com')
    const user = userEvent.setup()
    await retype(user, 'real.name@outlook.com')
    await user.click(save())
    await waitFor(() => expect(api.updateConnection).toHaveBeenCalledTimes(1))
    expect(api.updateConnection).toHaveBeenLastCalledWith(CID, { address: 'real.name@outlook.com' })
    // a setting alone leaves the address out
    await user.click(screen.getByRole('radio', { name: 'Nobody' }))
    await user.click(save())
    await waitFor(() => expect(api.updateConnection).toHaveBeenCalledTimes(2))
    expect(api.updateConnection).toHaveBeenLastCalledWith(CID, { contact_creation: 'none' })
  })

  it('an address and a setting together are one call', async () => {
    const api = fakeApi()
    show(api)
    await heading('outlook_abc@outlook.com')
    const user = userEvent.setup()
    await retype(user, 'real.name@outlook.com')
    await user.click(screen.getByRole('radio', { name: 'Nobody' }))
    await user.click(save())
    await waitFor(() => expect(api.updateConnection).toHaveBeenCalledTimes(1))
    expect(api.updateConnection).toHaveBeenCalledWith(CID, {
      address: 'real.name@outlook.com',
      contact_creation: 'none',
    })
  })

  it('a connection with no labels saves an address (no "Choose at least one label")', async () => {
    const api = fakeApi()
    show(api)
    await heading('outlook_abc@outlook.com')
    await retype(userEvent.setup(), 'real.name@outlook.com')
    await userEvent.setup().click(save())
    await waitFor(() => expect(api.updateConnection).toHaveBeenCalled())
    expect(screen.queryByText('Choose at least one label.')).toBeNull()
  })

  it('after a save the heading shows the new address, and the field too', async () => {
    let n = 0
    const api = fakeApi({
      identity: async () =>
        ok({ value: n++ === 0 ? 'outlook_abc@outlook.com' : 'real.name@outlook.com', kind: 'email' }),
      updateConnection: async () => ok(outlook({ identity_id: 'i-2' })),
    })
    show(api)
    await heading('outlook_abc@outlook.com')
    const user = userEvent.setup()
    await retype(user, 'Real.Name@outlook.com')
    await user.click(save())
    await heading('real.name@outlook.com')
    expect(field().value).toBe('real.name@outlook.com')
    expect(save().disabled).toBe(true)
  })

  it('capture_owned and a malformed address are shown in words, never as a raw code', async () => {
    const refusals: Array<Res<unknown>> = [
      {
        status: 409,
        body: null,
        code: 'capture_owned',
        message: 'x@y.test is already captured by a microsoft connection (0190-id)',
      },
      { status: 400, body: null, code: 'validation_error', message: 'address: invalid email address' },
      {
        status: 409,
        body: null,
        code: 'address_not_editable',
        message: 'only the address of a connection addressed by email can be changed',
      },
    ]
    const api = fakeApi({ updateConnection: async () => refusals.shift()! })
    show(api)
    await heading('outlook_abc@outlook.com')
    const user = userEvent.setup()
    await retype(user, 'taken@outlook.com')
    const texts: string[] = []
    for (let i = 0; i < 3; i++) {
      await user.click(save())
      const alert = await screen.findByRole('alert')
      texts.push(alert.textContent ?? '')
      await waitFor(() => expect(api.updateConnection).toHaveBeenCalledTimes(i + 1))
    }
    for (const t of texts) expect(t).not.toMatch(/capture_owned|validation_error|address_not_editable|0190-id/)
    expect(texts[0]).toMatch(/already.*captur/i)
    expect(texts[1]).toMatch(/email address/i)
    expect(field().value).toBe('taken@outlook.com')
  })

  it('a client-side non-address is refused with no call', async () => {
    const api = fakeApi()
    show(api)
    await heading('outlook_abc@outlook.com')
    const user = userEvent.setup()
    await retype(user, 'not an address')
    await user.click(save())
    expect((await screen.findByRole('alert')).textContent).toMatch(/email address/i)
    expect(api.updateConnection).not.toHaveBeenCalled()
  })

  it('axe: zero violations with the field', async () => {
    show(fakeApi())
    await heading('outlook_abc@outlook.com')
    const results = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } })
    expect(results.violations.map((v) => v.id)).toEqual([])
  })
})
