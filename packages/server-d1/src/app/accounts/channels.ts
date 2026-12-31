import { label } from './labels.js'

// [[UI828]] D1, [[UI1145]] D2: a channel is a provider of `connector_settings.list`; its id is the provider id and its words come from `labels.ts`.
export interface Channel {
  id: string
  label: string
}

export const GMAIL_CHANNEL: Channel = { id: 'gmail', label: label('gmail') }

/** [[UI828]] D1: a channel's setup view. */
export const channelHref = (channel: Channel): string => `/app/accounts?channel=${encodeURIComponent(channel.id)}`
