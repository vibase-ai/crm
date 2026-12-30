import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { type D1WorkerEnv } from './compose.js'
import { bootstrapD1, NOW, openWorkerD1, type WorkerD1, composeD1Worker } from './test/kit.js'

const GMAIL_ENV = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret',
  CREDENTIALS_KEY: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
}
const BASE = 'https://w.test'

let w: WorkerD1
beforeAll(async () => {
  w = await openWorkerD1()
}, 30_000)
afterAll(() => w?.dispose())
beforeEach(async () => {
  await w.reset()
  await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', agentName: 'bot', authOrgId: 'org_acme' },
    { now: NOW, newId: () => uuidv7(NOW) },
  )
})

const callback = (extra: Partial<D1WorkerEnv>) =>
  composeD1Worker({ DB: w.d1, AUTH_PROVIDER: '', PUBLIC_BASE_URL: BASE, ...GMAIL_ENV, ...extra }).fetch(
    new Request(`${BASE}/oauth/callback/google`),
  )

describe('D1 Worker reads GMAIL_BACKFILL_DAYS and ATTACHMENT_MAX_BYTES from env', () => {
  it('forwards GMAIL_BACKFILL_DAYS to parseGmailConfig (invalid value disables Gmail and logs problem)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const res = await callback({ GMAIL_BACKFILL_DAYS: '0' })
      expect(res.status).toBe(404)
      expect(warn.mock.calls.flat().join('\n')).toContain('GMAIL_BACKFILL_DAYS')
    } finally {
      warn.mockRestore()
    }
  })

  it('forwards ATTACHMENT_MAX_BYTES to parseGmailConfig (invalid value disables Gmail and logs problem)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const res = await callback({ ATTACHMENT_MAX_BYTES: '0' })
      expect(res.status).toBe(404)
      expect(warn.mock.calls.flat().join('\n')).toContain('ATTACHMENT_MAX_BYTES')
    } finally {
      warn.mockRestore()
    }
  })

  it('accepts valid GMAIL_BACKFILL_DAYS and ATTACHMENT_MAX_BYTES', async () => {
    const res = await callback({
      GMAIL_BACKFILL_DAYS: '7',
      ATTACHMENT_MAX_BYTES: '2048',
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('state_invalid')
  })
})
