// The SettingsSection composite ([[UI443]] D11): an `<h2>` title, an optional description and the content, in the Card look. `readOnly`
// makes its rows a `<dl>` (see `SettingsRow`).
import type { ReactNode } from 'react'
import { useId } from 'react'
import { ReadOnlyRowsContext } from './settings-row'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card'

export interface SettingsSectionProps {
  title: string
  description?: string
  /** The children are read-only `SettingsRow`s, rendered as a `<dl>`. */
  readOnly?: boolean
  /** UI1165 D3: a control at the right end of the header's title line. */
  action?: ReactNode
  children: ReactNode
}

export function SettingsSection({ title, description, readOnly = false, action, children }: SettingsSectionProps) {
  const headingId = useId()
  const head = (
    <>
      <CardTitle asChild>
        <h2 id={headingId} className="text-lg">
          {title}
        </h2>
      </CardTitle>
      {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
    </>
  )
  return (
    <Card asChild>
      <section aria-labelledby={headingId}>
        <CardHeader>
          {action ? (
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <div className="flex min-w-0 flex-col gap-1.5">{head}</div>
              <div className="shrink-0">{action}</div>
            </div>
          ) : (
            head
          )}
        </CardHeader>
        <CardContent>
          <ReadOnlyRowsContext.Provider value={readOnly}>
            {readOnly ? <dl className="m-0 flex flex-col gap-3">{children}</dl> : children}
          </ReadOnlyRowsContext.Provider>
        </CardContent>
      </section>
    </Card>
  )
}
