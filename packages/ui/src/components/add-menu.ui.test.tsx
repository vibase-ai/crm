// UI1165 D2, D3, D9: AddMenu, the one add control of a card header; ActionMenu's visible-text trigger; SettingsSection's header action slot.
import { describe, expect, it, vi } from 'vitest'
import { render, screen, userEvent, waitFor } from '#render'
import { ActionMenu } from './action-menu'
import { AddMenu } from './add-menu'
import { SettingsSection } from './settings-section'

const single = (l: string) => `Connect ${l}`

describe('ActionMenu text trigger (D3)', () => {
  it('with text the trigger shows it, is named by it and opens the same items', async () => {
    const onClick = vi.fn()
    render(
      <ActionMenu
        label="Ignored"
        text="Add channel"
        items={[
          { label: 'One', onClick },
          { label: 'Two', href: '/x' },
        ]}
      />,
    )
    const trigger = screen.getByRole('button', { name: 'Add channel' })
    expect(trigger.textContent).toBe('Add channel')
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    await userEvent.click(trigger)
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['One', 'Two'])
  })

  it('without text the trigger is the icon named by label', () => {
    render(<ActionMenu label="Actions: a" items={[{ label: 'One', onClick: () => {} }]} />)
    const trigger = screen.getByRole('button', { name: 'Actions: a' })
    expect(trigger.textContent).toBe('')
  })

  it('disabled ignores clicks', async () => {
    render(<ActionMenu label="L" text="Add" disabled items={[{ label: 'One', onClick: () => {} }]} />)
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('SettingsSection action slot (D3)', () => {
  it('draws the action inside the section header, beside the title', () => {
    render(
      <SettingsSection title="Cards" action={<button type="button">Act</button>}>
        body
      </SettingsSection>,
    )
    const section = screen.getByRole('region', { name: 'Cards' })
    const heading = screen.getByRole('heading', { name: 'Cards' })
    const act = screen.getByRole('button', { name: 'Act' })
    expect(section.contains(act)).toBe(true)
    expect(heading.closest('[data-slot="card-header"]')?.contains(act)).toBe(true)
  })

  it('draws nothing extra without an action', () => {
    render(<SettingsSection title="Cards">body</SettingsSection>)
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('AddMenu (D2)', () => {
  it('renders nothing for no item', () => {
    const { container } = render(<AddMenu label="Connect account" singleLabel={single} items={[]} />)
    expect(container.querySelector('[data-slot="add-menu"]')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('one href item is a link reading singleLabel(label) with the href', () => {
    const { container } = render(
      <AddMenu
        label="Add channel"
        singleLabel={(l) => `Set up ${l}`}
        items={[{ id: 'gmail', label: 'Gmail', href: '/app/accounts?channel=gmail' }]}
      />,
    )
    const link = screen.getByRole('link', { name: 'Set up Gmail' })
    expect(link.getAttribute('href')).toBe('/app/accounts?channel=gmail')
    expect(container.querySelector('[data-slot="add-menu"]')).toBeTruthy()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('one onClick item is a button that runs it', async () => {
    const onClick = vi.fn()
    render(<AddMenu label="Connect account" singleLabel={single} items={[{ id: 'gmail', label: 'Gmail', onClick }]} />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect Gmail' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('two or more items are a menu button named label; items carry the labels in order and run their actions', async () => {
    const a = vi.fn()
    const b = vi.fn()
    const { container } = render(
      <AddMenu
        label="Connect account"
        singleLabel={single}
        items={[
          { id: 'gmail', label: 'Gmail', onClick: a },
          { id: 'outlook', label: 'Outlook', onClick: b },
        ]}
      />,
    )
    expect(container.querySelector('[data-slot="add-menu"]')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Connect Gmail' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Connect account' }))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Gmail', 'Outlook'])
    await userEvent.click(screen.getByRole('menuitem', { name: 'Outlook' }))
    await waitFor(() => expect(b).toHaveBeenCalledTimes(1))
    expect(a).not.toHaveBeenCalled()
  })

  it('href items in a menu are links', async () => {
    render(
      <AddMenu
        label="Add channel"
        singleLabel={single}
        items={[
          { id: 'gmail', label: 'Gmail', href: '/g' },
          { id: 'microsoft', label: 'Microsoft', href: '/m' },
        ]}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Add channel' }))
    expect(screen.getByRole('menuitem', { name: 'Microsoft' }).getAttribute('href')).toBe('/m')
  })

  it('busy ignores clicks, as a single button and as a menu', async () => {
    const onClick = vi.fn()
    const { unmount } = render(
      <AddMenu busy label="L" singleLabel={single} items={[{ id: 'g', label: 'Gmail', onClick }]} />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Connect Gmail' }))
    expect(onClick).not.toHaveBeenCalled()
    unmount()
    render(
      <AddMenu
        busy
        label="Connect account"
        singleLabel={single}
        items={[
          { id: 'g', label: 'Gmail', onClick },
          { id: 'o', label: 'Outlook', onClick },
        ]}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Connect account' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(onClick).not.toHaveBeenCalled()
  })
})
