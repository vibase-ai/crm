// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  configuredView,
  deploymentView,
  dialog,
  inDialog,
  keysMissingView,
  kitEntry,
  LIST_PATH,
  MICROSOFT,
  noDialog,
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

// [[UI1145]] groups 1-3 and 7: the kit providers on the owner's Channels card, from the one `connector_settings.list` read, over the real API client and a fake fetch.
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

const card = () => screen.findByRole('region', { name: 'Channels' })
const loadedCard = async () => {
  const region = await card()
  await waitFor(() => expect(region.textContent).not.toContain('Loading channels…'))
  return region
}
const rowsOf = (region: HTMLElement) => within(region).queryByRole('list', { name: 'Channels' })
const rowTitles = (region: HTMLElement) =>
  rowsOf(region)
    ? within(rowsOf(region)!)
        .getAllByRole('listitem')
        .map((li) => li.querySelector('h3, strong, [data-title]')?.textContent ?? li.textContent)
    : []
/** [[UI1165]] D2: the header's add menu: one channel is a "Set up <name>" link, more are the "Add channel" menu of links. */
const addControl = (region: HTMLElement) => region.querySelector('[data-slot="card-header"] [data-slot="add-menu"]')
const offered = async (region: HTMLElement): Promise<{ name: string; href: string | null }[]> => {
  const menu = within(region).queryByRole('button', { name: 'Add channel' })
  if (menu) {
    await userEvent.setup().click(menu)
    const items = within(region)
      .getAllByRole('menuitem')
      .map((i) => ({ name: i.textContent ?? '', href: i.getAttribute('href') }))
    await userEvent.keyboard('{Escape}')
    return items
  }
  return within(region)
    .queryAllByRole('link', { name: /^Set up / })
    .filter((l) => addControl(region)?.contains(l))
    .map((l) => ({ name: (l.textContent ?? '').replace(/^Set up /, ''), href: l.getAttribute('href') }))
}
const offeredNames = async (region: HTMLElement) => (await offered(region)).map((o) => o.name)
const itemOf = (region: HTMLElement, title: string) =>
  within(rowsOf(region)!)
    .getAllByRole('listitem')
    .find((li) => li.textContent?.includes(title))!

const GMAIL_STATES: [string, ReturnType<typeof setupView>, 'row' | 'add' | 'none'][] = [
  ['setup', setupView(), 'add'],
  ['configured', configuredView(), 'row'],
  ['set by the deployment', deploymentView(), 'row'],
]
const KIT_STATES: [string, ProviderSettingsView, 'none' | 'set-up' | 'attention'][] = [
  ['none set', ZERNIO(), 'none'],
  ['configured', ZERNIO({ api_key: true, webhook_secret: true }), 'set-up'],
  ['partly set', ZERNIO({ api_key: true }), 'attention'],
]

describe('the card’s kit rows, per state (UI1145 D2, D3; group 1)', () => {
  describe.each(GMAIL_STATES)('beside Gmail %s', (_g, gmailView, gmailAt) => {
    it.each(KIT_STATES)('Zernio %s', async (_k, entry, kitAt) => {
      const r = rig({ GET: ok(gmailView) }, { kit: () => [entry] })
      show(r)
      const region = await loadedCard()
      const titles = rowTitles(region)
      expect(titles.some((t) => t.includes('Gmail'))).toBe(gmailAt === 'row')
      expect(titles.some((t) => t.includes('Zernio'))).toBe(kitAt !== 'none')
      const expected = [...(gmailAt === 'add' ? ['Gmail'] : []), ...(kitAt === 'none' ? ['Zernio'] : [])]
      if (expected.length === 0) expect(addControl(region)).toBeNull()
      else {
        const got = await offered(region)
        expect(got.map((o) => o.name)).toEqual(expected)
        for (const o of got) expect(o.href).toBe(`/app/accounts?channel=${o.name.toLowerCase()}`)
      }
      if (kitAt === 'none') {
        expect(within(region).queryByRole('link', { name: 'Edit: Zernio' })).toBeNull()
        expect(within(region).queryByRole('button', { name: 'Remove: Zernio' })).toBeNull()
      } else {
        const row = itemOf(region, 'Zernio')
        expect(within(row).getByText('Used by WhatsApp (Zernio).')).toBeTruthy()
        expect(within(region).getByRole('link', { name: 'Edit: Zernio' }).getAttribute('href')).toBe(
          '/app/accounts?channel=zernio',
        )
        expect(within(region).getByRole('button', { name: 'Remove: Zernio' })).toBeTruthy()
        expect(within(region).queryByRole('link', { name: 'View: Zernio' })).toBeNull()
        if (kitAt === 'set-up') {
          expect(within(row).getByText('Set up').getAttribute('data-tone')).toBe('success')
          expect(within(row).queryByText(/Missing:/)).toBeNull()
        } else {
          expect(within(row).getByText('Needs attention').getAttribute('data-tone')).toBe('warning')
          expect(within(row).getByText('Missing: Webhook secret')).toBeTruthy()
        }
      }
      // "No channel set up yet." only when no channel has a row.
      expect(region.textContent?.includes('No channel set up yet.')).toBe(gmailAt !== 'row' && kitAt === 'none')
      await noViolations()
    })
  })

  it('Gmail first, then the kit providers in the list’s order, with "Missing:" naming only the required unset settings by label', async () => {
    // Microsoft: client_id set, client_secret required and unset, tenant optional and unset.
    const microsoft = MICROSOFT({ client_id: 'cid' })
    show(
      rig({ GET: ok(configuredView()) }, { kit: () => [microsoft, ZERNIO({ api_key: true, webhook_secret: true })] }),
    )
    const region = await loadedCard()
    expect(rowTitles(region).map((t) => ['Gmail', 'Microsoft', 'Zernio'].find((n) => t.includes(n)))).toEqual([
      'Gmail',
      'Microsoft',
      'Zernio',
    ])
    const row = itemOf(region, 'Microsoft')
    expect(within(row).getByText('Missing: Client secret')).toBeTruthy()
    expect(within(row).getByText('Used by Outlook.')).toBeTruthy()
    expect(row.textContent).not.toContain('Tenant')
  })

  it('"No channel set up yet." only when no channel has a row; the header menu lists every none-set provider in the catalogue order', async () => {
    show(rig({ GET: ok(setupView()) }, { kit: () => [MICROSOFT(), ZERNIO()] }))
    const region = await loadedCard()
    expect(region.textContent).toContain('No channel set up yet.')
    expect(await offeredNames(region)).toEqual(['Gmail', 'Microsoft', 'Zernio'])
  })
})

describe('one read (UI1145 D2, D4; group 2)', () => {
  it('the card reads only connector_settings.list: no Gmail get, no per-provider get, no root path', async () => {
    const r = rig({ GET: ok(configuredView()) }, { kit: () => [ZERNIO({ api_key: true, webhook_secret: true })] })
    show(r)
    await loadedCard()
    await screen.findByRole('region', { name: 'Your accounts' })
    await settle()
    const settings = r.calls.filter((c) => c.url.includes('connector-settings'))
    expect(settings.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${LIST_PATH}`])
    expect(r.calls.every((c) => c.url.startsWith('/meta/v1/'))).toBe(true)
  })

  it('pending shows "Loading channels…" until the list answers', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    show(rig({ GET: ok(setupView()) }, { list: async () => (await gate, ok({ data: [setupView(), ZERNIO()] })) }))
    const region = await card()
    expect(region.textContent).toContain('Loading channels…')
    expect(addControl(region)).toBeNull()
    release()
    await waitFor(() => expect(region.textContent).not.toContain('Loading channels…'))
    expect(addControl(region)).toBeTruthy()
    expect(within(region).getByRole('button', { name: 'Add channel' })).toBeTruthy()
  })

  it.each([
    ['a 500', () => refusal(500, 'internal_error')],
    ['a thrown request', 'throw' as const],
    ['a list without Gmail’s entry', () => ok({ data: [ZERNIO()] })],
  ])('a failed read (%s): the alert and one Retry, which reads once more', async (_n, first) => {
    let n = 0
    const r = rig(
      { GET: ok(setupView()) },
      {
        list: () =>
          n++ === 0
            ? first === 'throw'
              ? Promise.reject(new Error('network'))
              : first()
            : ok({ data: [setupView(), ZERNIO()] }),
      },
    )
    show(r)
    const region = await card()
    expect((await within(region).findByRole('alert')).textContent).toContain(
      'The connector settings could not be read.',
    )
    expect(region.textContent).not.toContain('No channel set up yet.')
    expect(within(region).getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
    await userEvent.setup().click(within(region).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(region.textContent).toContain('No channel set up yet.'))
    expect(r.calls.filter((c) => c.url === LIST_PATH)).toHaveLength(2)
  })

  it('Gmail keys-missing: Gmail’s alert, Gmail not offered, the kit providers still offered', async () => {
    show(rig({ GET: ok(keysMissingView()) }, { kit: () => [ZERNIO()] }))
    const region = await loadedCard()
    expect(within(region).getByRole('alert').textContent).toContain('CREDENTIALS_KEY')
    expect(await offeredNames(region)).toEqual(['Zernio'])
  })

  it('a list holding only Gmail leaves the card as it was', async () => {
    show(rig({ GET: ok(setupView()) }))
    const region = await loadedCard()
    expect(region.textContent).toContain('No channel set up yet.')
    expect(await offeredNames(region)).toEqual(['Gmail'])
  })
})

describe('Remove, from the row (UI1145 D5; group 3)', () => {
  const removeRig = (answer: () => ReturnType<typeof ok> | ReturnType<typeof refusal> | 'throw') => {
    let entry = ZERNIO({ api_key: true, webhook_secret: true })
    const r = rig(
      { GET: ok(setupView()) },
      {
        kit: () => [entry],
        kitCall: (method, id) => {
          if (method !== 'DELETE' || id !== 'zernio') return undefined
          const a = answer()
          if (a === 'throw') throw new Error('network')
          if (a.status === 200) entry = ZERNIO()
          return a.status === 200 ? ok(entry) : a
        },
      },
    )
    show(r)
    return r
  }
  const deletes = (r: ReturnType<typeof rig>) => r.calls.filter((c) => c.method === 'DELETE')

  it('asks first in labels; Cancel sends nothing; Remove sends DELETE of the provider; the row goes, the add menu offers it, "Removed." shows', async () => {
    const r = removeRig(() => ok({}))
    const region = await loadedCard()
    const user = userEvent.setup()
    await user.click(within(region).getByRole('button', { name: 'Remove: Zernio' }))
    const d = await dialog()
    expect(within(d).getByText('Remove the Zernio settings?')).toBeTruthy()
    expect(d.textContent).toContain('WhatsApp (Zernio) will stop working until the Zernio settings are saved again.')
    await inDialog('Cancel')
    await noDialog()
    expect(deletes(r)).toEqual([])
    await user.click(within(region).getByRole('button', { name: 'Remove: Zernio' }))
    await inDialog('Remove')
    await waitFor(() => expect(region.textContent).toContain('Removed.'))
    expect(deletes(r).map((c) => c.url)).toEqual(['/meta/v1/connector-settings/zernio'])
    expect(within(region).queryByRole('button', { name: 'Remove: Zernio' })).toBeNull()
    expect(await offeredNames(region)).toEqual(['Gmail', 'Zernio'])
    await noViolations()
  })

  it('a refusal shows the server’s message and keeps the row', async () => {
    removeRig(() => refusal(409, 'x'))
    const region = await loadedCard()
    await userEvent.setup().click(within(region).getByRole('button', { name: 'Remove: Zernio' }))
    await inDialog('Remove')
    expect((await within(region).findByRole('alert')).textContent).toBe('server says x')
    expect(within(region).getByRole('button', { name: 'Remove: Zernio' })).toBeTruthy()
  })

  it('a thrown request shows the fallback text', async () => {
    removeRig(() => 'throw')
    const region = await loadedCard()
    await userEvent.setup().click(within(region).getByRole('button', { name: 'Remove: Zernio' }))
    await inDialog('Remove')
    expect((await within(region).findByRole('alert')).textContent).toBe('The settings could not be removed. Try again.')
  })
})

describe('the old card is gone (UI1145 D1; group 7)', () => {
  it('the owner’s list view has no "Connector settings" section and no "Retry provider settings", with kit providers installed or the list failing', async () => {
    show(rig({ GET: ok(configuredView()) }, { kit: () => [ZERNIO({ api_key: true })] }))
    await loadedCard()
    expect(screen.queryByRole('region', { name: 'Connector settings' })).toBeNull()
    expect(document.body.textContent).not.toContain('Connector settings')
    cleanup()
    show(rig({ GET: ok(setupView()) }, { list: () => refusal(500, 'internal_error') }))
    const region = await card()
    await within(region).findByRole('alert')
    expect(screen.queryByRole('button', { name: 'Retry provider settings' })).toBeNull()
    expect(document.body.textContent).not.toContain('Connector settings')
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
  })
})

describe('markup in an id or a server string is text (UI1145 D7; group 6)', () => {
  it('a provider id, a connector id and a setting name holding markup render as text on the card', async () => {
    const evil = kitEntry('<img src=x>', ['<b>y</b>'], [{ name: '<i>k</i>', secret: true, set: true }])
    show(rig({ GET: ok(setupView()) }, { kit: () => [evil] }))
    const region = await loadedCard()
    expect(region.querySelector('img, b, i')).toBeNull()
    expect(region.textContent).toContain('<img src=x>')
    expect(region.textContent).toContain('<b>y</b>')
  })
})
