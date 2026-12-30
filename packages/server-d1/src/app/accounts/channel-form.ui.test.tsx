// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  kitEntry,
  MICROSOFT,
  MICROSOFT_URI,
  noViolations,
  ok,
  refusal,
  rig,
  settle,
  setupView,
  show,
  ZERNIO,
} from '../../test/gmail-rig.js'
import type { ProviderSettingsView } from '../session/types.js'

// [[UI1145]] groups 4-6: the kit provider's setup view at `?channel=<id>`, over the real API client and a fake fetch. Gmail's own view is `gmail-panel.ui.test.tsx`.
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
const open = (id: string) => history.replaceState(null, '', `/app/accounts?channel=${encodeURIComponent(id)}`)
const GET_ZERNIO = '/meta/v1/connector-settings/zernio'
const reads = (r: ReturnType<typeof rig>) => r.calls.filter((c) => c.url.includes('connector-settings'))
const back = () => screen.getByRole('link', { name: 'Back to Connected accounts' })

describe('the view’s routing (UI1145 D6; group 4)', () => {
  beforeEach(() => open('zernio'))

  it('reads connector_settings.get for the id and shows the form titled by the label', async () => {
    const r = rig(
      { GET: ok(setupView()) },
      { kitCall: (m, id) => (m === 'GET' && id === 'zernio' ? ok(ZERNIO()) : undefined) },
    )
    show(r)
    expect((await screen.findByRole('heading', { level: 1, name: 'Zernio' })).textContent).toBe('Zernio')
    await screen.findByRole('group', { name: 'Zernio settings' })
    expect(document.title).toBe('Zernio · Connected accounts · Vibase')
    expect(reads(r).map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${GET_ZERNIO}`])
    expect(back().getAttribute('href')).toBe('/app/accounts')
    await noViolations()
  })

  it('shows a loading line while the read is pending, and "no channel" only after a 404 not_found', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    open('acme')
    document.title = 'Vibase'
    show(rig({ GET: ok(setupView()) }, { kitCall: async () => (await gate, undefined) }))
    expect(await screen.findByText('Loading Acme settings…')).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1, name: 'Connected accounts' })).toBeTruthy()
    expect(document.title).toBe('Vibase')
    expect(screen.queryByText(/There is no channel called/)).toBeNull()
    release()
    expect((await screen.findByText('There is no channel called acme.')).textContent).toBe(
      'There is no channel called acme.',
    )
    expect(screen.queryByText('Loading Acme settings…')).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: 'Connected accounts' })).toBeTruthy()
    expect(document.title).toBe('Vibase')
  })

  it('a failed read: the alert and Retry, which reads again', async () => {
    let n = 0
    const r = rig(
      { GET: ok(setupView()) },
      { kitCall: () => (n++ === 0 ? refusal(500, 'internal_error') : ok(ZERNIO())) },
    )
    show(r)
    expect((await screen.findByRole('alert')).textContent).toBe('The connector settings could not be read.')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('group', { name: 'Zernio settings' })
    expect(reads(r)).toHaveLength(2)
  })

  it('a non-owner is told so and makes no read', async () => {
    document.title = 'Vibase'
    const r = rig()
    show(r, 'member')
    await screen.findByText('Only the workspace owner sets up channels.')
    await settle()
    expect(r.calls).toEqual([])
    // The id is no concern of a non-owner: heading and title stay the page's own.
    expect(screen.getByRole('heading', { level: 1, name: 'Connected accounts' })).toBeTruthy()
    expect(document.title).toBe('Vibase')
  })

  it('?channel=gmail still renders Gmail’s panel, read from Gmail’s own get', async () => {
    open('gmail')
    const r = rig({ GET: ok(setupView()) })
    show(r)
    await screen.findByRole('region', { name: 'Gmail' })
    expect(r.calls.map((c) => c.url)).toEqual(['/meta/v1/connector-settings/gmail'])
  })
})

describe('the form keeps its behaviour (UI1145 D6; group 5, 1125.13-1125.16)', () => {
  const openMicrosoft = (
    entry: ProviderSettingsView,
    patch?: (body: any) => ReturnType<typeof ok> | ReturnType<typeof refusal>,
  ) => {
    open('microsoft')
    const r = rig(
      { GET: ok(setupView()) },
      {
        kitCall: (m, id, body) =>
          id !== 'microsoft' ? undefined : m === 'GET' ? ok(entry) : m === 'PATCH' ? patch?.(body) : undefined,
      },
    )
    show(r)
    return r
  }
  const saveButton = () => screen.getByRole('button', { name: 'Save' })
  const patches = (r: ReturnType<typeof rig>) => r.calls.filter((c) => c.method === 'PATCH')

  it('shows a plain value filled, a secret never filled with "Set" or "Not set" under it, and the redirect URI block', async () => {
    openMicrosoft(MICROSOFT({ client_id: 'cid', client_secret: true }))
    const form = await screen.findByRole('group', { name: 'Microsoft settings' })
    expect((within(form).getByLabelText('Client ID') as HTMLInputElement).value).toBe('cid')
    const secret = within(form).getByLabelText('Client secret') as HTMLInputElement
    expect(secret.value).toBe('')
    expect(secret.type).toBe('password')
    expect(within(form).getByText('Set')).toBeTruthy()
    expect(within(form).getByText('Used by Outlook.')).toBeTruthy()
    expect(within(form).getByText('Add this redirect URI to the app registration at Microsoft:')).toBeTruthy()
    expect(within(form).getByText(MICROSOFT_URI)).toBeTruthy()
    expect(within(form).getByRole('button', { name: 'Copy redirect URI' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
    expect(form.querySelector('[name="client_id"]')).not.toBeNull()
    expect(form.querySelector('[name="client_secret"]')).not.toBeNull()
  })

  it('no redirect URI block when the entry’s redirect_uri is null', async () => {
    open('zernio')
    show(rig({ GET: ok(setupView()) }, { kitCall: () => ok(ZERNIO({ api_key: true })) }))
    const form = await screen.findByRole('group', { name: 'Zernio settings' })
    expect(within(form).queryByText(/redirect URI/)).toBeNull()
    expect(within(form).queryByRole('button', { name: 'Copy redirect URI' })).toBeNull()
  })

  it('Save PATCHes every plain setting (blank as null) and only the secrets that were typed; "Saved." and the fields refill from the answer', async () => {
    const saved = MICROSOFT({ client_id: 'new', client_secret: true })
    const r = openMicrosoft(MICROSOFT({ client_id: 'old', tenant: 'common' }), () => ok(saved))
    const user = userEvent.setup()
    const form = await screen.findByRole('group', { name: 'Microsoft settings' })
    await user.clear(within(form).getByLabelText('Client ID'))
    await user.type(within(form).getByLabelText('Client ID'), 'new')
    await user.clear(within(form).getByLabelText('Tenant'))
    await user.click(saveButton())
    await within(form).findByText('Saved.')
    expect(patches(r).map((c) => [c.url, c.body])).toEqual([
      ['/meta/v1/connector-settings/microsoft', { settings: { client_id: 'new', tenant: null }, secrets: {} }],
    ])
    // The typed secret goes in the next one only.
    await user.type(within(form).getByLabelText('Client secret'), 's3cret')
    await user.click(saveButton())
    await waitFor(() => expect(patches(r)).toHaveLength(2))
    expect(patches(r)[1]!.body.secrets).toEqual({ client_secret: 's3cret' })
    await waitFor(() => expect((within(form).getByLabelText('Client secret') as HTMLInputElement).value).toBe(''))
    expect(within(form).getByText('Set')).toBeTruthy()
    expect((within(form).getByLabelText('Client ID') as HTMLInputElement).value).toBe('new')
    expect(document.body.textContent).not.toContain('s3cret')
    expect(document.body.textContent).toContain('Saved.')
  })

  it.each([
    [409, 'instance_keys_missing'],
    [400, 'validation_error'],
  ])('a %s (%s) shows the server’s message and keeps what was typed', async (status, code) => {
    openMicrosoft(MICROSOFT(), () => refusal(status, code))
    const user = userEvent.setup()
    const form = await screen.findByRole('group', { name: 'Microsoft settings' })
    await user.type(within(form).getByLabelText('Client secret'), 'typed')
    await user.click(saveButton())
    expect((await within(form).findByRole('alert')).textContent).toBe(`server says ${code}`)
    expect((within(form).getByLabelText('Client secret') as HTMLInputElement).value).toBe('typed')
    expect(document.body.textContent).not.toContain('Saved.')
  })

  it('stays on the view after Save', async () => {
    openMicrosoft(MICROSOFT(), () => ok(MICROSOFT({ client_id: 'a' })))
    await screen.findByRole('group', { name: 'Microsoft settings' })
    await userEvent.setup().click(saveButton())
    await screen.findByText('Saved.')
    expect(location.search).toBe('?channel=microsoft')
  })
})

describe('labels (UI1145 D7; group 6)', () => {
  it('fields are labelled in words and keep their declared name attribute', async () => {
    open('acme-crm')
    const entry = kitEntry(
      'acme-crm',
      ['acme-crm'],
      [{ name: 'client_id' }, { name: 'api_key', secret: true }, { name: 'webhook_secret', secret: true }],
    )
    show(rig({ GET: ok(setupView()) }, { kitCall: () => ok(entry) }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Acme crm' })).toBeTruthy()
    const form = await screen.findByRole('group', { name: 'Acme crm settings' })
    for (const [text, name] of [
      ['Client ID', 'client_id'],
      ['API key', 'api_key'],
      ['Webhook secret', 'webhook_secret'],
    ] as const)
      expect((within(form).getByLabelText(text) as HTMLInputElement).name).toBe(name)
  })

  it('an id in the address and strings from the server holding markup are text on the view', async () => {
    const evil = kitEntry('<img src=x>', ['<b>y</b>'], [{ name: '<i>k</i>' }], {
      redirect_uri: 'https://x.test/<script>',
    })
    open('<img src=x>')
    show(rig({ GET: ok(setupView()) }, { kitCall: () => ok(evil) }))
    await screen.findByRole('group', { name: '<img src=x> settings' })
    expect(document.querySelector('img, b, i, script')).toBeNull()
    expect(document.body.textContent).toContain('<b>y</b>')
    await noViolations()
  })
})
