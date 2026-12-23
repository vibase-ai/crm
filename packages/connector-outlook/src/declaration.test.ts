import { describe, expect, it } from 'vitest'
import { createFakeHost, type AuthorizeInput } from '@vibase/connector'
import outlook from './index.js'
import { authorize } from './authorize.js'
import { FAKE_CLIENT_ID } from './fake-microsoft.js'

// [[CHN1131]] group 6 ([[CHN211]] D13, D14): the connector's declaration and `authorize`.
const input = (capabilities: AuthorizeInput['capabilities'] = ['capture', 'send']): AuthorizeInput => ({
  redirect_uri: 'https://crm.example.test/connectors/microsoft/oauth/callback',
  state: 'signed.state.value',
  code_challenge: 'challenge-43-characters-long-xxxxxxxxxxxxxxxxx',
  capabilities,
})
const SETTINGS = { client_id: FAKE_CLIENT_ID, client_secret: 'secret-value-123' }
const ask = async (capabilities?: AuthorizeInput['capabilities'], settings: Record<string, string> = SETTINGS) => {
  const answer = await authorize(input(capabilities), createFakeHost({ settings }))
  if (!('url' in answer)) throw new Error(`refused: ${JSON.stringify(answer)}`)
  return new URL(answer.url)
}
const scopesOf = (u: URL) => u.searchParams.get('scope')!.split(' ')

describe('CHN1131 group 6: the declaration', () => {
  it('is exactly D13: channel email, capture and send, receives mail, authorize with complete and no connect', () => {
    expect(outlook).toMatchObject({
      kind: 'vibase.connector',
      id: 'outlook',
      channels: ['email'],
      capabilities: ['capture', 'send'],
      receives: { where: { kind: ['mail'] } },
    })
    expect(typeof outlook.authorize).toBe('function')
    expect(typeof outlook.complete).toBe('function')
    expect(outlook.connect).toBeUndefined()
    // CHN1132: the first round and the subscriptions start from `connected`, the two Workflows are declared, and the tick is the 15-minute dispatcher
    expect(typeof outlook.connected).toBe('function')
    expect(Object.keys(outlook.workflows ?? {}).sort()).toEqual(['maintain', 'sync'])
    expect(outlook.tick?.every_minutes).toBe(15)
  })

  it('has the handlers the deploy’s static checks demand of capture and send: handle is real since #1132, send and reconcile since #1133', async () => {
    // `handle` ignores an event for a connection it does not know and touches nothing; `send` and `reconcile` are the draft send's (CHN1133), proven in send.test.ts.
    const host = createFakeHost({ connections: [{ id: 'c1', capabilities: ['capture', 'send'] }] })
    expect(await outlook.handle?.({ type: 'notification', kind: 'mail', connection_id: 'zz' }, host)).toBeUndefined()
    expect(host.recorded).toMatchObject({ captures: [], statuses: [], storedCredentials: [], workflowCreations: [] })
    // a notification of a connection it knows is no longer ignored: its client_state is checked against the credential, and without one it is dropped
    await outlook.handle?.({ type: 'notification', kind: 'mail', connection_id: 'c1', client_state: 'x' }, host)
    expect(host.recorded.workflowCreations).toEqual([])
    expect(typeof outlook.send).toBe('function')
    expect(typeof outlook.reconcile).toBe('function')
    // a connection with no credential to refresh: the send is refused for it, not sent, and answers without a stand-in message
    const outcome = await outlook.send?.(
      {
        connection_id: 'c1',
        channel: 'email',
        client_ref: 'r',
        post: { to: [], cc: [], bcc: [], subject: '', text: '' } as never,
      },
      host,
    )
    expect(outcome).toMatchObject({ kind: 'not_sent', code: 'reauth_required' })
    expect(JSON.stringify(outcome)).not.toContain('not available yet')
  })

  it('reads contact_creation sent on a new connection (the default of Gmail’s)', () => {
    // Either declared `sent` or the kit's default left to apply: the declaration never names another policy.
    expect(outlook.contact_creation === undefined || outlook.contact_creation === 'sent').toBe(true)
    expect(outlook.address_kind === undefined || outlook.address_kind === 'email').toBe(true)
  })
})

describe('CHN1131 group 6: authorize builds Microsoft’s consent URL', () => {
  it('goes to login.microsoftonline.com/<tenant>/oauth2/v2.0/authorize with the stored tenant, default common', async () => {
    const u = await ask()
    expect(`${u.origin}${u.pathname}`).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize')
    const t = await ask(undefined, { ...SETTINGS, tenant: 'contoso.com' })
    expect(t.pathname).toBe('/contoso.com/oauth2/v2.0/authorize')
  })

  it('carries the client id, the given redirect URI, state and challenge, and the documented fixed parameters', async () => {
    const u = await ask()
    const i = input()
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: FAKE_CLIENT_ID,
      response_type: 'code',
      redirect_uri: i.redirect_uri,
      response_mode: 'query',
      state: i.state,
      code_challenge: i.code_challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    })
    expect(u.toString()).not.toContain('secret-value-123')
  })

  it('asks the scopes per asked capability: capture alone has no Mail.ReadWrite or Mail.Send', async () => {
    expect(scopesOf(await ask(['capture'])).sort()).toEqual(['Mail.Read', 'User.Read', 'offline_access'])
    expect(scopesOf(await ask(['send'])).sort()).toEqual(['Mail.ReadWrite', 'Mail.Send', 'User.Read', 'offline_access'])
    expect(scopesOf(await ask(['capture', 'send'])).sort()).toEqual([
      'Mail.Read',
      'Mail.ReadWrite',
      'Mail.Send',
      'User.Read',
      'offline_access',
    ])
  })

  it('refuses settings_missing without a client id or without a secret, naming neither value', async () => {
    const missing: Array<Record<string, string>> = [
      {},
      { client_id: FAKE_CLIENT_ID },
      { client_secret: 'secret-value-123' },
    ]
    for (const settings of missing) {
      const answer = await authorize(input(), createFakeHost({ settings }))
      expect(answer).toMatchObject({ refused: { code: 'settings_missing' } })
      expect(JSON.stringify(answer)).not.toContain('secret-value-123')
    }
  })
})
