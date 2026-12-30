import { describe, expect, it } from 'vitest'
import type { StorageBinding } from '@vibase/storage'
import { createApp } from './app.js'

// [[CHN737]] D7 ([[CHN748]] group 1): Gmail's route exists only when the composition hands `createApp` a settings port. The Postgres composition hands none.
// [[API1146]] D1: the kit providers' root routes are gone whatever the composition hands: the operations are the only way in.
describe('an app composed with no connector settings port (the Postgres composition)', () => {
  const app = createApp({ storage: () => ({}) as StorageBinding })

  it.each(['GET', 'PUT', 'DELETE'])('%s /connector-settings/gmail is no route', async (method) => {
    const res = await app.request('/connector-settings/gmail', { method, headers: { authorization: 'Bearer x' } })
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([404, 'not_found'])
  })
})

describe('the root routes for kit providers are gone ([[API1146]] D1)', () => {
  const app = createApp({
    storage: () => ({}) as StorageBinding,
    connectorSettings: {
      port: { read: async () => [], apply: async () => undefined, delete: async () => undefined },
      env: {},
      invalidate: () => undefined,
    },
  })
  it.each([
    ['GET', '/connector-settings'],
    ['GET', '/connector-settings/zernio'],
    ['PUT', '/connector-settings/zernio'],
    ['DELETE', '/connector-settings/zernio'],
  ])('%s %s is no route even with a settings port', async (method, path) => {
    const res = await app.request(path, { method, headers: { authorization: 'Bearer x' } })
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([404, 'not_found'])
  })
})
