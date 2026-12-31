// The AddMenu composite (UI1165 D2): the one "add a thing" control of a card header.
import type { ReactNode } from 'react'

export interface AddMenuItem {
  id: string
  label: string
  href?: string
  onClick?: () => void
}

export interface AddMenuProps {
  label: string
  singleLabel: (itemLabel: string) => string
  items: AddMenuItem[]
  busy?: boolean
}

export function AddMenu(_props: AddMenuProps): ReactNode {
  return null
}
