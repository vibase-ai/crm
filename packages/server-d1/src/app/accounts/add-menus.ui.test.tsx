// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  configuredView,
  connection,
  MICROSOFT,
  ok,
  refusal,
  rig,
  setupView,
  show,
  settle,
  ZERNIO,
} from '../../test/gmail-rig.js'

// [[UI1165]] groups 3-7: the add menu in each card's header (D1-D5, D9), channel names in words (D6) and the account rows (D7).
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

const SENTENCE = 'Set up a channel above to connect an account.'
const OUTLOOK = { id: 'outlook', connect: 'oauth' }
const never = () => new Promise<never>(() => {})
const outlookRow = (id: string, over: Record<string, unknown> = {}) => ({
  ...connection(id),
  provider: 'microsoft',
  connector: 'outlook',
  ...over,
})

const yours = async () => {
  const region = await screen.findByRole('region', { name: 'Your accounts' })
  await settle()
  return region
}
const channelsCard = async () => {
  const region = await screen.findByRole('region', { name: 'Channels' })
  await waitFor(() => expect(region.textContent).not.toContain('Loading channels…'))
  return region
}
const addMenuOf = (region: HTMLElement) => region.querySelector('[data-slot="card-header"] [data-slot="add-menu"]')
/** What the card's header offers: a single item's control text, or the menu's items after opening it. */
async function offered(region: HTMLElement, menu: string, single: RegExp): Promise<string[]> {
  const trigger = within(region).queryByRole('button', { name: menu })
  if (trigger) {
    await userEvent.setup().click(trigger)
    const names = within(region)
      .getAllByRole('menuitem')
      .map((i) => i.textContent ?? '')
    await userEvent.keyboard('{Escape}')
    return names
  }
  const one = [...within(region).queryAllByRole('button'), ...within(region).queryAllByRole('link')].find((e) =>
    single.test(e.textContent ?? ''),
  )
  return one ? [one.textContent ?? ''] : []
}

type ReadState = 'pending' | 'ok' | 'failed'
type Entry = 'configured' | 'not configured' | 'absent'
const entryOf = (e: Entry) =>
  e === 'configured'
    ? [MICROSOFT({ client_id: 'cid', client_secret: true })]
    : e === 'not configured'
      ? [MICROSOFT()]
      : []

describe('Your accounts offer set (D4), owner', () => {
  const cases: Array<[ReadState, 'configured' | 'setup', Entry, string[], 'menu' | 'sentence' | 'nothing']> = [
    ['pending', 'configured', 'configured', [], 'nothing'],
    ['failed', 'configured', 'configured', ['Outlook'], 'nothing'],
    ['ok', 'configured', 'configured', ['Gmail', 'Outlook'], 'menu'],
    ['ok', 'configured', 'not configured', ['Gmail'], 'menu'],
    ['ok', 'configured', 'absent', ['Gmail', 'Outlook'], 'menu'],
    ['ok', 'setup', 'configured', ['Outlook'], 'menu'],
    ['ok', 'setup', 'absent', ['Outlook'], 'menu'],
    ['ok', 'setup', 'not configured', [], 'sentence'],
  ]
  it.each(cases)('read %s, Gmail %s, Microsoft %s offers %j', async (read, gmail, entry, items, shows) => {
    const view = gmail === 'configured' ? configuredView() : setupView()
    const r = rig(
      { GET: ok(view) },
      {
        kit: () => entryOf(entry),
        installed: [OUTLOOK],
        ...(read === 'pending' ? { list: never as never } : read === 'failed' ? { list: refusal(500, 'boom') } : {}),
      },
    )
    show(r)
    const region = await yours()
    const header = region.querySelector('[data-slot="card-header"]')!
    if (items.length === 0) {
      expect(addMenuOf(region)).toBeNull()
    } else {
      expect(addMenuOf(region)).toBeTruthy()
      const got = await offered(region, 'Connect account', /^Connect /)
      expect(got.map((g) => g.replace(/^Connect /, ''))).toEqual(items)
    }
    expect(within(region).queryByText(SENTENCE) !== null).toBe(shows === 'sentence')
    expect(header.contains(within(region).queryByText(SENTENCE))).toBe(false)
  })

  it('one item is the button "Connect Gmail" in the card header, as the browser scripts find it', async () => {
    show(rig({ GET: ok(configuredView()) }))
    const region = await yours()
    const button = within(region).getByRole('button', { name: 'Connect Gmail' })
    expect(region.querySelector('[data-slot="card-header"]')!.contains(button)).toBe(true)
    expect(within(region).queryByRole('button', { name: 'Connect account' })).toBeNull()
  })
})

describe('Your accounts offer set (D4), a member and a read-only viewer', () => {
  it('a member is always offered Gmail and each connector, before any read, Gmail first', async () => {
    show(rig({ GET: ok(setupView()) }, { installed: [OUTLOOK] }), 'member')
    const region = await yours()
    expect(await offered(region, 'Connect account', /^Connect /)).toEqual(['Gmail', 'Outlook'])
  })

  it('without connections:write there is no menu and no sentence', async () => {
    show(rig({ GET: ok(setupView()) }, { installed: [OUTLOOK] }), 'owner', ['connections:read'])
    const region = await yours()
    expect(addMenuOf(region)).toBeNull()
    expect(within(region).queryByText(SENTENCE)).toBeNull()
    expect(within(region).queryByRole('button', { name: /Connect/ })).toBeNull()
  })

  it('the list keeps no connect control of its own: the empty list says so and has no button', async () => {
    show(rig({ GET: ok(configuredView()) }, { installed: [OUTLOOK] }), 'member')
    const region = await yours()
    const content = region.querySelector('[data-slot="card-content"]')!
    expect(within(content as HTMLElement).queryByRole('button')).toBeNull()
    expect(within(region).getAllByRole('button', { name: /Connect/ })).toHaveLength(1)
  })
})

describe('Channels card header menu (D2, D5)', () => {
  it('one addable channel: a "Set up Gmail" link to ?channel=gmail in the card header; no Add button, no toggled list', async () => {
    show(rig({ GET: ok(setupView()) }))
    const region = await channelsCard()
    const link = within(region).getByRole('link', { name: 'Set up Gmail' })
    expect(link.getAttribute('href')).toBe('/app/accounts?channel=gmail')
    expect(addMenuOf(region)).toBeTruthy()
    expect(within(region).queryByRole('button', { name: 'Add' })).toBeNull()
    expect(within(region).queryByRole('list', { name: 'Channels you can add' })).toBeNull()
  })

  it('two or more: an "Add channel" menu with a Set up link per channel, by label()', async () => {
    show(rig({ GET: ok(setupView()) }, { kit: () => [ZERNIO(), MICROSOFT()] }))
    const region = await channelsCard()
    await userEvent.setup().click(within(region).getByRole('button', { name: 'Add channel' }))
    const items = within(region).getAllByRole('menuitem')
    expect(items.map((i) => i.textContent)).toEqual(['Gmail', 'Zernio', 'Microsoft'])
    expect(items.map((i) => i.getAttribute('href'))).toEqual([
      '/app/accounts?channel=gmail',
      '/app/accounts?channel=zernio',
      '/app/accounts?channel=microsoft',
    ])
    expect(within(region).queryByRole('list', { name: 'Channels you can add' })).toBeNull()
  })

  it('nothing addable: no control; loading and a failed read: none either', async () => {
    show(rig({ GET: ok(configuredView()) }, { kit: () => [ZERNIO({ api_key: true, webhook_secret: true })] }))
    expect(addMenuOf(await channelsCard())).toBeNull()
    cleanup()
    show(rig({ GET: ok(setupView()) }, { list: never as never }))
    expect(addMenuOf(await screen.findByRole('region', { name: 'Channels' }))).toBeNull()
    cleanup()
    show(rig({ GET: ok(setupView()) }, { list: refusal(500, 'boom') }))
    const failed = await channelsCard()
    expect(addMenuOf(failed)).toBeNull()
    expect(within(failed).queryByRole('link', { name: /Set up/ })).toBeNull()
  })
})

describe('one component for both cards (D9, obligation 5)', () => {
  it('each card header holds an AddMenu root with its label, and both menus and the rows name each id with the same words', async () => {
    const r = rig(
      { GET: ok(setupView()) },
      {
        kit: () => [ZERNIO(), MICROSOFT({ client_id: 'cid', client_secret: true })],
        installed: [OUTLOOK, { id: 'zernio-dms', connect: 'oauth' }],
        connections: () => [outlookRow('o1')],
      },
    )
    show(r)
    const channels = await channelsCard()
    const mine = await yours()
    for (const [region, name] of [
      [channels, 'Add channel'],
      [mine, 'Connect account'],
    ] as const) {
      const root = region.querySelector('[data-slot="card-header"] [data-slot="add-menu"]')
      expect(root).toBeTruthy()
      expect(within(root as HTMLElement).getByRole('button', { name })).toBeTruthy()
    }
    const connectLabels = await offered(mine, 'Connect account', /^Connect /)
    expect(connectLabels).toEqual(['Outlook', 'WhatsApp (Zernio)'])
    await userEvent.setup().click(within(channels).getByRole('button', { name: 'Add channel' }))
    const channelLabels = within(channels)
      .getAllByRole('menuitem')
      .map((i) => i.textContent)
    expect(channelLabels).toEqual(['Gmail', 'Zernio'])
    // The row of the connector names it with the same word as the Connect menu.
    const row = within(within(mine).getByRole('list', { name: 'Your connected accounts' })).getAllByRole('listitem')[0]!
    expect(within(row).getByText('Outlook')).toBeTruthy()
    // Rows and notices never carry a raw id.
    expect(mine.textContent).not.toMatch(/\boutlook\b(?!\.com)/)
    expect(mine.textContent).not.toMatch(/Connector |Provider |microsoft/)
  })
})

describe('names in words (D6)', () => {
  it('a 501 provider_not_configured on a connector reads "<label> is not set up yet. …"', async () => {
    show(rig({ GET: ok(setupView()) }, { installed: [OUTLOOK] }), 'member')
    // Gmail and Outlook both offered: open the menu and choose Outlook.
    const region = await yours()
    await userEvent.setup().click(within(region).getByRole('button', { name: 'Connect account' }))
    await userEvent.click(within(region).getByRole('menuitem', { name: 'Outlook' }))
    const alert = await screen.findByText(/is not set up yet/)
    expect(alert.textContent).toBe('Outlook is not set up yet. Ask the workspace owner to set it up.')
  })

  it('the menu, rows and notice read Gmail as "Gmail"', async () => {
    show(rig({ GET: ok(setupView()) }, { connections: () => [connection('g1')] }), 'member')
    const region = await yours()
    expect(await offered(region, 'Connect account', /^Connect /)).toEqual(['Connect Gmail'])
  })
})

describe('account rows (D7)', () => {
  const rowOf = (region: HTMLElement, n = 0) =>
    within(within(region).getByRole('list', { name: /connected accounts/ })).getAllByRole('listitem')[n]!

  it('a Gmail row names its channel, then the sync line', async () => {
    show(rig({ GET: ok(configuredView()) }, { connections: () => [connection('g1')] }))
    const row = rowOf(await yours())
    const text = row.textContent ?? ''
    expect(text.indexOf('Gmail')).toBeGreaterThan(-1)
    expect(text.indexOf('Gmail', text.indexOf('g1@x.test') + 1)).toBeLessThan(text.indexOf('Not synced yet'))
  })

  it('a connector row names its channel in words and loses Connector/Provider lines', async () => {
    show(rig({ GET: ok(configuredView()) }, { connections: () => [outlookRow('o1')], installed: [OUTLOOK] }))
    const row = rowOf(await yours())
    const text = row.textContent ?? ''
    expect(text).not.toContain('Connector ')
    expect(text).not.toContain('Provider ')
    expect(text.indexOf('Outlook')).toBeGreaterThan(-1)
    expect(text.indexOf('Outlook')).toBeLessThan(text.indexOf('Not synced yet'))
  })

  it("another member's connector row: the mailbox line, the channel, then the sync lines", async () => {
    show(
      rig(
        { GET: ok(configuredView()) },
        { connections: () => [outlookRow('o2', { owner_id: 'someone-else' })], installed: [OUTLOOK] },
      ),
    )
    const others = await screen.findByRole('region', { name: "Other members' accounts" })
    const text = rowOf(others).textContent ?? ''
    const a = text.indexOf("Another member's mailbox")
    const b = text.indexOf('Outlook')
    const c = text.indexOf('Not synced yet')
    expect(a).toBeGreaterThan(-1)
    expect(a).toBeLessThan(b)
    expect(b).toBeLessThan(c)
  })

  it('a connector row with no address is titled "Outlook account"', async () => {
    const r = rig({ GET: ok(configuredView()) }, { connections: () => [outlookRow('o1')], installed: [OUTLOOK] })
    // The address read for this row fails.
    const real = r.api.identityAddress
    r.api.identityAddress = async (id: string) => ({ ...(await real(id)), status: 404, body: null }) as never
    show(r)
    const row = rowOf(await yours())
    expect(row.textContent).toContain('Outlook account')
    expect(row.textContent).not.toContain('Connected account')
  })

  it('a disconnected connector row is titled by its label too', async () => {
    const r = rig({ GET: ok(configuredView()) }, { connections: () => [], installed: [OUTLOOK] })
    r.api.disconnectedConnections = async () =>
      ({
        status: 200,
        body: [outlookRow('o9', { disconnected_at: '2026-12-01T10:00:00.000Z', status: 'disconnected' })],
      }) as never
    r.api.identityAddress = async () => ({ status: 404, body: null }) as never
    show(r)
    const region = await screen.findByRole('region', { name: 'Disconnected mailboxes' })
    expect(region.textContent).toContain('Outlook account')
    expect(region.textContent).not.toContain('Gmail account')
  })
})
