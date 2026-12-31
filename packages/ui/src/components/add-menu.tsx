// The AddMenu composite (UI1165 D2): the one "add a thing" control of a card header, shared by every card that adds something (Channels: add a channel;
// Your accounts: connect an account). It draws nothing for no item; for one item a plain secondary control (a link for an `href`, a button for an
// `onClick`) reading `singleLabel(item.label)`, because a menu of one would only add a click; for two or more an `ActionMenu` whose trigger shows `label`.
// `busy` ignores clicks. Place it with `SettingsSection`'s `action` slot. The root carries `data-slot="add-menu"`.
import { cn } from '../lib/utils'
import { ActionMenu } from './action-menu'
import { Button } from './button'
import { buttonVariants } from './ui/button'

export interface AddMenuItem {
  id: string
  /** The thing's display name: it is the menu item's text, and `singleLabel`'s argument for a lone item. */
  label: string
  /** The item navigates here (a link). */
  href?: string
  /** The item runs this (a button). */
  onClick?: () => void
}

export interface AddMenuProps {
  /** The trigger's visible text and accessible name with two or more items: "Connect account", "Add channel". */
  label: string
  /** The control's text when there is exactly one item: `(l) => \`Connect ${l}\``. */
  singleLabel: (itemLabel: string) => string
  items: AddMenuItem[]
  /** The control shows its busy state and ignores clicks. */
  busy?: boolean
}

export function AddMenu({ label, singleLabel, items, busy = false }: AddMenuProps) {
  const [only] = items
  if (!only) return null
  if (items.length > 1)
    return (
      <div data-slot="add-menu">
        <ActionMenu
          label={label}
          text={label}
          disabled={busy}
          items={items.map((i) => ({
            label: i.label,
            ...(i.href !== undefined ? { href: i.href } : {}),
            ...(i.onClick ? { onClick: i.onClick } : {}),
          }))}
        />
      </div>
    )
  const text = singleLabel(only.label)
  return (
    <div data-slot="add-menu">
      {only.href !== undefined ? (
        <a
          href={only.href}
          {...(busy ? { 'aria-disabled': true } : {})}
          className={cn(buttonVariants({ variant: 'secondary' }), busy && 'pointer-events-none opacity-50')}
          onClick={(event) => {
            if (busy) event.preventDefault()
          }}
        >
          {text}
        </a>
      ) : (
        <Button variant="secondary" busy={busy} {...(only.onClick ? { onClick: only.onClick } : {})}>
          {text}
        </Button>
      )}
    </div>
  )
}
