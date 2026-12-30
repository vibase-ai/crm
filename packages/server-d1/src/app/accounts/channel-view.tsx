// [[UI828]] D1, D6, [[UI1145]] D6: a channel's setup view at `/app/accounts?channel=<id>`. Gmail's panel (`gmail-panel.tsx`) holds Gmail's form and states; any other id is a kit provider's form (`channel-form.tsx`),
// which the operation answers `404 not_found` for an id nothing installed declares. Anyone but the owner gets a line and the way back, and nothing is requested ([[CHN749]] P1).
// The id comes from the address bar: it is rendered as text, never markup.
import { useEffect } from 'react'
import { SettingsPage } from '@vibase/ui/components'
import { type ChannelFormApi, ChannelFormView, useProviderEntry } from './channel-form.js'
import { GMAIL_DESCRIPTION, type GmailApi, GmailPanel, useGmailSettings } from './gmail-panel.js'
import { label } from './labels.js'
import { BackLink } from './settings.js'

export type ChannelViewApi = GmailApi & ChannelFormApi

const GMAIL_ID = 'gmail'

export function ChannelView({ api, channelId, owner }: { api: ChannelViewApi; channelId: string; owner: boolean }) {
  const isGmail = channelId === GMAIL_ID
  const gmail = useGmailSettings(api, owner && isGmail)
  const entry = useProviderEntry(api, channelId, owner && !isGmail)
  // The channel's own words only once it is known to exist: Gmail, or a kit provider whose entry was read. Anything else (loading, 404, a non-owner's id) keeps the page's own title.
  const known = isGmail || (owner && entry.load.kind === 'ready')
  const name = known ? label(channelId) : 'Connected accounts'
  useEffect(() => {
    if (known) document.title = `${name} · Connected accounts · Vibase`
  }, [name, known])

  return (
    <SettingsPage title={name} {...(owner && isGmail ? { description: GMAIL_DESCRIPTION } : {})} actions={<BackLink />}>
      {!owner ? (
        <p className="text-sm">Only the workspace owner sets up channels.</p>
      ) : isGmail ? (
        <GmailPanel api={api} gmail={gmail} />
      ) : (
        <ChannelFormView api={api} provider={channelId} entry={entry} />
      )}
    </SettingsPage>
  )
}
