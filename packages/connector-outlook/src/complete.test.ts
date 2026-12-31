import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeHost, type AuthorizeInput, type CompleteInput } from '@vibase/connector'
import { authorize } from './authorize.js'
import { complete } from './complete.js'
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, createFakeMicrosoft, type FakeAccount } from './fake-microsoft.js'

// [[CHN1131]] group 7 ([[CHN211]] D13, planner decision 2): `complete` against a fake Microsoft written from Microsoft's documented token, `/me` and error shapes (`fixtures.ts` cites each page).
const REDIRECT = 'https://crm.example.test/connectors/microsoft/oauth/callback'
const VERIFIER = 'v'.repeat(43)
const SETTINGS = { client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET }
const ANN: FakeAccount = {
  id: 'a1b2c3d4-0000-4000-8000-000000000001',
  mail: 'Ann@Contoso.com',
  userPrincipalName: 'ann@contoso.onmicrosoft.com',
  displayName: 'Ann Lee',
}
const NOW = Date.parse('2026-12-22T10:00:00.000Z')

async function challengeOf(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/** Runs authorize, the person's consent and complete as core does, against `ms`. */
async function connect(
  ms: ReturnType<typeof createFakeMicrosoft>,
  o: {
    account?: FakeAccount
    asked?: CompleteInput['capabilities']
    scope?: string
    settings?: Record<string, string>
    verifier?: string
  } = {},
) {
  const asked = o.asked ?? ['capture', 'send']
  const host = createFakeHost({ settings: o.settings ?? SETTINGS })
  const auth: AuthorizeInput = {
    redirect_uri: REDIRECT,
    state: 'st',
    code_challenge: await challengeOf(VERIFIER),
    capabilities: asked,
  }
  const answer = await authorize(auth, host)
  if (!('url' in answer)) throw new Error('authorize refused')
  const back = new URL(ms.consent(answer.url, o.account ?? ANN, o.scope === undefined ? {} : { scope: o.scope }))
  return complete(
    {
      code: back.searchParams.get('code')!,
      redirect_uri: REDIRECT,
      code_verifier: o.verifier ?? VERIFIER,
      capabilities: asked,
    },
    host,
    { fetch: ms.fetch, now: () => NOW },
  )
}
const refusal = (a: unknown) => (a as { refused?: { code: string; message: string } }).refused
afterEach(() => vi.restoreAllMocks())

describe('CHN1131 group 7: complete, the success', () => {
  it('answers account_id from /me id, the address from mail, the display name, both capabilities, and the credential', async () => {
    const ms = createFakeMicrosoft()
    const a = (await connect(ms)) as Record<string, any>
    expect(a.refused).toBeUndefined()
    expect(a).toMatchObject({
      account_id: ANN.id,
      address: 'Ann@Contoso.com',
      display_name: 'Ann Lee',
      capabilities: ['capture', 'send'],
    })
    expect(Object.keys(a.credential).sort()).toEqual([
      'client_state',
      'notification_url',
      'refresh_token',
      'refreshed_at',
    ])
    expect(a.credential.notification_url).toBe('https://crm.example.test/connectors/microsoft/notifications')
    expect(a.credential.refreshed_at).toBe(new Date(NOW).toISOString())
    expect(a.credential.refresh_token).toBe(ms.lastRefreshToken)
    expect(JSON.stringify(a)).not.toContain('at-')
  })

  it('exchanges the code with the stored secret and the verifier at the stored tenant, and calls /me then the inbox with the new token', async () => {
    const ms = createFakeMicrosoft()
    await connect(ms, { settings: { ...SETTINGS, tenant: 'contoso.com' } })
    expect(ms.tokenCalls).toHaveLength(1)
    expect(ms.tokenCalls[0]).toMatchObject({
      tenant: 'contoso.com',
      form: {
        grant_type: 'authorization_code',
        client_id: FAKE_CLIENT_ID,
        client_secret: FAKE_CLIENT_SECRET,
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
      },
    })
    expect(ms.graphCalls.map((c) => [c.method, c.path.split('?')[0]])).toEqual([
      ['GET', '/me'],
      ['GET', '/me/mailFolders/inbox'],
    ])
    expect(ms.graphCalls.every((c) => /^Bearer at-\d+$/.test(c.authorization ?? ''))).toBe(true)
  })

  it('uses userPrincipalName when mail is null', async () => {
    const a = await connect(createFakeMicrosoft(), { account: { ...ANN, mail: null } })
    expect(a).toMatchObject({ address: 'ann@contoso.onmicrosoft.com' })
  })

  // #1162: a personal account signed in by an alias (the owner's login address) has `mail` null and a `userPrincipalName` that is the login alias, not the mailbox: the mailbox is the primary `SMTP:` proxy address.
  const ALIASED: FakeAccount = {
    ...ANN,
    mail: null,
    userPrincipalName: 'ori@makelinks.co',
    proxyAddresses: ['smtp:ori@makelinks.co', 'SMTP:benocodes@outlook.com'],
  }
  it('#1162: with mail null the mailbox is the primary SMTP proxy address, not the login alias', async () => {
    const a = await connect(createFakeMicrosoft(), { account: ALIASED })
    expect(a).toMatchObject({ address: 'benocodes@outlook.com' })
  })

  it('#1162: mail wins over proxy addresses, and with neither the login name is the last resort', async () => {
    expect(await connect(createFakeMicrosoft(), { account: { ...ALIASED, mail: 'Real@Outlook.com' } })).toMatchObject({
      address: 'Real@Outlook.com',
    })
    expect(
      await connect(createFakeMicrosoft(), { account: { ...ALIASED, proxyAddresses: ['smtp:ori@makelinks.co'] } }),
    ).toMatchObject({ address: 'ori@makelinks.co' })
  })

  it('reads the granted scope in both prefix forms and any case: capabilities follow what Microsoft reports', async () => {
    const cases: Array<[string, string[]]> = [
      ['https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read', ['capture']],
      ['Mail.Read User.Read', ['capture']],
      ['mail.read user.read', ['capture']],
      ['https://graph.microsoft.com/MAIL.READWRITE https://graph.microsoft.com/Mail.Send', ['capture', 'send']],
      ['Mail.ReadWrite Mail.Send User.Read', ['capture', 'send']],
      ['Mail.ReadWrite User.Read', ['capture']],
      ['Mail.Read Mail.Send', ['capture']],
      ['Mail.Send User.Read Mail.Read', ['capture']],
    ]
    for (const [scope, expected] of cases) {
      const a = await connect(createFakeMicrosoft(), { scope })
      expect(a, scope).toMatchObject({ capabilities: expected })
    }
  })

  it('answers only the capabilities that were asked', async () => {
    const a = await connect(createFakeMicrosoft(), {
      asked: ['capture'],
      scope: 'Mail.ReadWrite Mail.Send Mail.Read User.Read',
    })
    expect(a).toMatchObject({ capabilities: ['capture'] })
  })

  it('derives the notification URL from the redirect URI it is given, whatever the base (a path prefix, a port)', async () => {
    const via = async (redirect_uri: string) => {
      const ms = createFakeMicrosoft()
      const host = createFakeHost({ settings: SETTINGS })
      const auth = await authorize(
        { redirect_uri, state: 'st', code_challenge: await challengeOf(VERIFIER), capabilities: ['capture'] },
        host,
      )
      if (!('url' in auth)) throw new Error('refused')
      const back = new URL(ms.consent(auth.url, ANN))
      const a = (await complete(
        { code: back.searchParams.get('code')!, redirect_uri, code_verifier: VERIFIER, capabilities: ['capture'] },
        host,
        { fetch: ms.fetch, now: () => NOW },
      )) as Record<string, any>
      return a.credential.notification_url
    }
    expect(await via('https://crm.example.test:8443/base/connectors/microsoft/oauth/callback')).toBe(
      'https://crm.example.test:8443/base/connectors/microsoft/notifications',
    )
    expect(await via('http://localhost:8787/connectors/microsoft/oauth/callback')).toBe(
      'http://localhost:8787/connectors/microsoft/notifications',
    )
  })

  it('a client_state is 32 random bytes in base64url, and two connects differ', async () => {
    const one = (await connect(createFakeMicrosoft())) as Record<string, any>
    const two = (await connect(createFakeMicrosoft())) as Record<string, any>
    for (const a of [one, two]) {
      expect(a.credential.client_state).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(atob(a.credential.client_state.replace(/-/g, '+').replace(/_/g, '/')).length).toBe(32)
    }
    expect(one.credential.client_state).not.toBe(two.credential.client_state)
  })
})

describe('CHN1131 group 7: complete, the refusals', () => {
  it('a token error (a code that does not match) is exchange_failed', async () => {
    const ms = createFakeMicrosoft()
    expect(refusal(await connect(ms, { verifier: 'w'.repeat(43) }))).toMatchObject({ code: 'exchange_failed' })
    expect(ms.graphCalls).toEqual([])
  })

  it('a wrong client secret (invalid_client) is exchange_failed', async () => {
    const ms = createFakeMicrosoft({ clientSecret: 'another' })
    expect(refusal(await connect(ms))).toMatchObject({ code: 'exchange_failed' })
  })

  it('no mail read scope granted is scope_missing, with no Graph call', async () => {
    const ms = createFakeMicrosoft()
    expect(refusal(await connect(ms, { scope: 'User.Read' }))).toMatchObject({ code: 'scope_missing' })
    expect(refusal(await connect(ms, { scope: 'Mail.Send User.Read' }))).toMatchObject({ code: 'scope_missing' })
    expect(refusal(await connect(ms, { asked: ['send'], scope: 'Mail.Read User.Read' }))).toMatchObject({
      code: 'scope_missing',
    })
    expect(ms.graphCalls).toEqual([])
  })

  it('MailboxNotEnabledForRESTAPI and a 404 inbox are mailbox_unsupported', async () => {
    for (const mailbox of ['not_enabled', 'not_found'] as const) {
      const ms = createFakeMicrosoft()
      ms.mailbox = mailbox
      expect(refusal(await connect(ms)), mailbox).toMatchObject({ code: 'mailbox_unsupported' })
    }
  })

  it('an inbox that is unavailable for now (503) is exchange_failed, not mailbox_unsupported', async () => {
    const ms = createFakeMicrosoft()
    ms.mailbox = 'unavailable'
    expect(refusal(await connect(ms))).toMatchObject({ code: 'exchange_failed' })
  })

  it('settings gone between authorize and complete are exchange_failed, with no request to Microsoft', async () => {
    const ms = createFakeMicrosoft()
    const a = await complete(
      { code: 'c', redirect_uri: REDIRECT, code_verifier: VERIFIER, capabilities: ['capture'] },
      createFakeHost({ settings: {} }),
      { fetch: ms.fetch, now: () => NOW },
    )
    expect(refusal(a)).toMatchObject({ code: 'exchange_failed' })
    expect(ms.tokenCalls).toEqual([])
  })

  it('no refusal and no log line holds a token, the code or the secret', async () => {
    const lines: string[] = []
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')))
    const answers = []
    for (const o of [{ verifier: 'w'.repeat(43) }, { scope: 'User.Read' }, {}])
      answers.push(await connect(createFakeMicrosoft(), o))
    const ms = createFakeMicrosoft()
    ms.mailbox = 'not_enabled'
    answers.push(await connect(ms))
    const text = JSON.stringify(answers.map((a) => refusal(a) ?? null)) + lines.join('\n')
    for (const secret of [FAKE_CLIENT_SECRET, VERIFIER, 'at-', 'rt-', 'code-'])
      expect(text, secret).not.toContain(secret)
  })
})
