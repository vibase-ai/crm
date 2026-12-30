import { describe, expect, it } from 'vitest'
import { label, labels } from './labels.js'

// [[UI1145]] D7, group 6: one label function: the table of official ids, then the humaniser of a name.
describe('label', () => {
  it.each([
    ['microsoft', 'Microsoft'],
    ['zernio', 'Zernio'],
    ['outlook', 'Outlook'],
    ['zernio-dms', 'WhatsApp (Zernio)'],
    ['gmail', 'Gmail'],
  ])('the official id %s is "%s"', (id, text) => expect(label(id)).toBe(text))

  it.each([
    ['client_id', 'Client ID'],
    ['api_key', 'API key'],
    ['webhook_secret', 'Webhook secret'],
    ['client_secret', 'Client secret'],
    ['tenant', 'Tenant'],
    ['acme-crm', 'Acme crm'],
    ['redirect_uri', 'Redirect URI'],
    ['oauth_url', 'OAUTH URL'],
  ])('the name %s is humanised to "%s"', (name, text) => expect(label(name)).toBe(text))

  it('an inherited property name is not an official id, and markup stays itself', () => {
    expect(label('__proto__')).toBe('Proto')
    expect(label('constructor')).toBe('Constructor')
    expect(label('<img src=x>')).toBe('<img src=x>')
    expect(label('')).toBe('')
  })

  it('labels joins them', () => expect(labels(['outlook', 'zernio-dms'])).toBe('Outlook, WhatsApp (Zernio)'))
})
