import { describe, expect, it } from 'vitest'
import type { StorageBinding } from '@vibase/storage'
import { createApp } from './app.js'

// [[API1146]] D1, [[API1147]] D1: no connector's settings have a root route, whatever the composition hands `createApp`: the operations are the only way in.
describe('an app composed with no connector settings port (the Postgres composition)', () => {
  const app = createApp({ storage: () => ({}) as StorageBinding })

  it.each(['GET', 'PUT', 'DELETE'])('%s /connector-settings/gmail is no route', async (method) => {
    const res = await app.request('/connector-settings/gmail', { method, headers: { authorization: 'Bearer x' } })
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([404, 'not_found'])
  })
})

describe('the root routes are gone, Gmail’s too ([[API1146]] D1, [[API1147]] D1)', () => {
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
    ['GET', '/connector-settings/gmail'],
    ['PUT', '/connector-settings/gmail'],
    ['DELETE', '/connector-settings/gmail'],
    ['GET', '/connector-settings/zernio'],
    ['PUT', '/connector-settings/zernio'],
    ['DELETE', '/connector-settings/zernio'],
  ])('%s %s is no route even with a settings port', async (method, path) => {
    const res = await app.request(path, { method, headers: { authorization: 'Bearer x' } })
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([404, 'not_found'])
  })
})
