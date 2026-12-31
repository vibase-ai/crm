// The ActionMenu composite (#916): a set of actions behind one button, on Radix `DropdownMenu` (the WAI-ARIA menu button pattern).
// The button carries `aria-haspopup="menu"` and `aria-expanded`, and its accessible name is `label` (it shows only an icon); the open
// `menu` is labelled by the button and holds one `menuitem` per action. Enter, Space or ArrowDown on the button opens it with focus on the
// first item; arrow keys move between items and wrap; Escape or a click outside closes it and focus goes back to the button.
// Non-modal: the page behind it is neither hidden from assistive technology nor made inert. Not portalled: the menu stays in the DOM right
// after its button, inside the page's landmarks (axe's `region` rule), and is positioned `fixed` beside the button.
// A button item runs its `onClick` after the menu has closed and focus is back on the button, so a dialog the action opens records the
// button as its opener and returns focus there. A link item is an `<a href>` that navigates as a link does. A destructive item is marked
// `data-variant="destructive"` and drawn in the destructive colour.
import { ChevronDown, Ellipsis } from 'lucide-react'
import { DropdownMenu } from 'radix-ui'
import { useRef } from 'react'
import { cn } from '../lib/utils'
import { buttonVariants } from './ui/button'

export interface ActionMenuItem {
  label: string
  /** A button item: called once the menu has closed. */
  onClick?: () => void
  /** A link item: navigates here. Wins over `onClick`. */
  href?: string
  destructive?: boolean
}

export interface ActionMenuProps {
  /** The button's accessible name, and so the menu's (with `text`, the name is the text). */
  label: string
  items: ActionMenuItem[]
  /** UI1165 D3: visible text on the trigger (named by it, with a chevron); without it the trigger is the icon named by `label`. */
  text?: string
  /** UI1165: the trigger ignores clicks (a busy add menu). */
  disabled?: boolean
}

const itemClass =
  'flex w-full cursor-default items-center rounded-sm px-2 py-1.5 text-sm outline-none select-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[variant=destructive]:text-destructive'

export function ActionMenu({ label, items, text, disabled = false }: ActionMenuProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const pending = useRef<(() => void) | null>(null)
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger
        ref={trigger}
        disabled={disabled}
        aria-busy={disabled ? true : undefined}
        {...(text === undefined ? { 'aria-label': label } : {})}
        className={cn(
          buttonVariants({ variant: 'secondary', size: text === undefined ? 'sm' : 'default' }),
          text === undefined && 'px-2',
        )}
      >
        {text === undefined ? (
          <Ellipsis aria-hidden="true" className="size-4" />
        ) : (
          <>
            {text}
            <ChevronDown aria-hidden="true" className="size-4" />
          </>
        )}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content
        align="end"
        sideOffset={4}
        loop
        className="z-50 min-w-40 rounded-md border bg-background p-1 text-foreground shadow-md"
        onCloseAutoFocus={(event) => {
          const run = pending.current
          pending.current = null
          if (!run) return
          event.preventDefault()
          trigger.current?.focus()
          run()
        }}
      >
        {items.map((item) => {
          const variant = item.destructive ? 'destructive' : 'default'
          return item.href !== undefined ? (
            <DropdownMenu.Item key={item.label} asChild data-variant={variant} className={itemClass}>
              <a href={item.href}>{item.label}</a>
            </DropdownMenu.Item>
          ) : (
            <DropdownMenu.Item
              key={item.label}
              data-variant={variant}
              className={itemClass}
              onSelect={() => {
                pending.current = item.onClick ?? null
              }}
            >
              {item.label}
            </DropdownMenu.Item>
          )
        })}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  )
}
