// [[UI1145]] D7: the words for a provider, a connector or a setting. The entry and the kit declare no label, so the app has one function: a short table of the official ids, then a humaniser of the name.
// A label is always rendered as text, never markup.
const OFFICIAL: Record<string, string> = {
  gmail: 'Gmail',
  microsoft: 'Microsoft',
  zernio: 'Zernio',
  outlook: 'Outlook',
  'zernio-dms': 'WhatsApp (Zernio)',
}

const CAPITALS = new Set(['id', 'api', 'url', 'uri', 'oauth'])

/** `client_id` is "Client ID", `api_key` "API key", `acme-crm` "Acme crm". */
function humanise(name: string): string {
  const words = name.split(/[_-]+/).filter((w) => w !== '')
  if (words.length === 0) return name
  return words
    .map((w, i) => {
      const lower = w.toLowerCase()
      if (CAPITALS.has(lower)) return lower.toUpperCase()
      return i === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower
    })
    .join(' ')
}

export const label = (id: string): string => (Object.hasOwn(OFFICIAL, id) ? OFFICIAL[id]! : humanise(id))

/** "Outlook, WhatsApp (Zernio)" */
export const labels = (ids: readonly string[]): string => ids.map(label).join(', ')
