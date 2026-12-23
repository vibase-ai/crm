import type { Capability } from '@vibase/connector'

// [[CHN211]] D13: the scopes asked per capability, and what a token's `scope` says was granted.
const ALWAYS = ['offline_access', 'User.Read']

/** The scopes to ask for the capabilities: `offline_access User.Read`, plus `Mail.Read` for capture and `Mail.ReadWrite Mail.Send` for send (ReadWrite is the draft send's). */
export function scopesFor(capabilities: readonly Capability[]): string {
  const scopes = [...ALWAYS]
  if (capabilities.includes('capture')) scopes.push('Mail.Read')
  if (capabilities.includes('send')) scopes.push('Mail.ReadWrite', 'Mail.Send')
  return scopes.join(' ')
}

const GRAPH = 'https://graph.microsoft.com/'

/** A token's `scope` as a set of lower-cased names: space-separated, each with or without the Graph prefix, percent-encoded or not (the documentation's sample shows it encoded). */
function scopeSet(scope: string): Set<string> {
  let text = scope
  try {
    text = decodeURIComponent(scope)
  } catch {
    // not percent-encoded text: read as it is
  }
  const out = new Set<string>()
  for (const raw of text.split(/[\s,]+/)) {
    const item = raw.toLowerCase()
    if (item === '') continue
    out.add(item.startsWith(GRAPH) ? item.slice(GRAPH.length) : item)
  }
  return out
}

/** The asked capabilities the scope grants: `capture` with `Mail.Read` or `Mail.ReadWrite`, `send` with `Mail.ReadWrite` and `Mail.Send`; in the order asked. */
export function grantedCapabilities(scope: string, asked: readonly Capability[]): Capability[] {
  const held = scopeSet(scope)
  const granted: Record<string, boolean> = {
    capture: held.has('mail.read') || held.has('mail.readwrite'),
    send: held.has('mail.readwrite') && held.has('mail.send'),
  }
  return asked.filter((c) => granted[c] === true)
}
