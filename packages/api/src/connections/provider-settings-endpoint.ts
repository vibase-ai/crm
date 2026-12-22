// [[CHN1125]] ([[CHN213]] D12): the owner's endpoint for an installed kit provider's settings, `/connector-settings` (the index) and `/connector-settings/<provider>`. A root route like Gmail's ([[CHN737]]): no registry
// operation, scope, OpenAPI entry or MCP tool. It reads the same port over the control store and seals a secret as Gmail's are. No answer, refusal, log line or audit row of it holds a secret's plaintext or sealed text.
import { z } from 'zod'
import type { Context } from 'hono'
import { ApiError } from '../errors.js'
import type { AppEnv } from '../rest/app.js'
import { credentialsKeyOf } from './config.js'
import { connectorRedirectUri, publicBaseUrlOf } from './connector-oauth.js'
import { sealSetting } from './connector-settings.js'
import type { InstalledConnector } from './installed.js'
import {
  GMAIL_SETTINGS_PATH,
  type ConnectorSettingRow,
  type ConnectorSettingValue,
  type ConnectorSettingsRuntime,
  SettingsRefusal,
  readJsonBody,
  requireOwnerSession,
} from './settings-endpoint.js'

export const PROVIDER_SETTINGS_INDEX_PATH = '/connector-settings'
export const PROVIDER_SETTINGS_PATH = '/connector-settings/:provider'
const GMAIL_ID = GMAIL_SETTINGS_PATH.slice(GMAIL_SETTINGS_PATH.lastIndexOf('/') + 1)

type Definition = NonNullable<InstalledConnector['provider']['settings']>[number]
interface KitProvider {
  id: string
  settings: readonly Definition[]
  connectors: string[]
  /** Whether an installed connector of the provider connects through the browser: the owner then registers the redirect URI at the provider ([[CHN211]] D12). */
  oauth: boolean
}

/** The installed kit providers that declare settings, with the connectors that use each, sorted by id. Gmail's id is never one: its route and view are Gmail's own (planner decision 4). */
export function providersWithSettings(installed: readonly InstalledConnector[]): KitProvider[] {
  const byId = new Map<string, KitProvider>()
  for (const c of installed) {
    const { id, settings } = c.provider
    if (id === GMAIL_ID || !settings || settings.length === 0) continue
    const found = byId.get(id) ?? { id, settings, connectors: [], oauth: false }
    found.connectors.push(c.id)
    if (typeof c.authorize === 'function') found.oauth = true
    byId.set(id, found)
  }
  return [...byId.values()]
    .map((p) => ({ ...p, connectors: p.connectors.sort() }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

const notFound = () => new ApiError(404, 'not_found', 'not found')

function putShape(provider: KitProvider) {
  return z.strictObject({
    settings: z.strictObject(
      Object.fromEntries(provider.settings.filter((s) => !s.secret).map((s) => [s.name, z.string().nullish()])),
    ),
    secrets: z
      .strictObject(
        Object.fromEntries(provider.settings.filter((s) => s.secret).map((s) => [s.name, z.string().optional()])),
      )
      .optional(),
  })
}

export interface ProviderSettingsHandlerDeps {
  runtime: ConnectorSettingsRuntime
  installed: readonly InstalledConnector[]
  clock: () => Date
  newId: () => string
  randomBytes: (n: number) => Uint8Array
}

/** `GET /connector-settings` and `GET`, `PUT`, `DELETE /connector-settings/<provider>`, behind the `/v1` authenticator. */
export function providerSettingsHandlers(deps: ProviderSettingsHandlerDeps) {
  const { port, env } = deps.runtime

  /** One provider's view: its definitions, with a secret only as set and a plain value as stored. */
  const viewOf = (provider: KitProvider, rows: readonly ConnectorSettingRow[], origin: string) => {
    const latest = rows.reduce<ConnectorSettingRow | undefined>(
      (a, r) => (a === undefined || r.updatedAt > a.updatedAt ? r : a),
      undefined,
    )
    const settings = provider.settings.map((d) => {
      const row = rows.find((r) => r.name === d.name)
      return {
        name: d.name,
        secret: d.secret === true,
        required: d.required === true,
        set: row !== undefined,
        value: d.secret === true || row === undefined || row.secret ? null : row.value,
      }
    })
    return {
      provider: provider.id,
      connectors: provider.connectors,
      settings,
      configured: settings.every((s) => !s.required || s.set),
      ...(provider.oauth ? { redirect_uri: connectorRedirectUri(publicBaseUrlOf(env) ?? origin, provider.id) } : {}),
      updated_at: latest?.updatedAt ?? null,
      updated_by: latest?.updatedBy ?? null,
    }
  }

  const providerOf = (c: Context<AppEnv>): KitProvider => {
    const found = providersWithSettings(deps.installed).find((p) => p.id === c.req.param('provider'))
    if (!found) throw notFound()
    return found
  }

  async function write(c: Context<AppEnv>, provider: KitProvider): Promise<void> {
    const body = await readJsonBody(c, putShape(provider))
    const rows = await port.read(provider.id)
    // Values are stored trimmed. An omitted, null or blank plain setting is cleared; an omitted or blank secret is kept.
    const values: Record<string, string | undefined> = {}
    for (const [name, value] of Object.entries({ ...body.settings, ...body.secrets }))
      if (typeof value === 'string' && value.trim() !== '') values[name] = value.trim()
    const problems: { setting: string; message: string }[] = []
    for (const d of provider.settings) {
      const value = values[d.name]
      if (value === undefined) {
        if (d.required && !(d.secret && rows.some((r) => r.name === d.name)))
          problems.push({ setting: d.name, message: `${d.name}: is required` })
        continue
      }
      const message = d.check?.(value)
      if (message) problems.push({ setting: d.name, message })
    }
    if (problems.length > 0)
      throw new SettingsRefusal(
        400,
        'validation_error',
        `invalid connector settings: ${problems.map((p) => p.setting).join(', ')}`,
        { details: problems },
      )
    const { key, keyVersion } = credentialsKeyOf(env)
    const sealing = provider.settings.some((d) => d.secret && values[d.name] !== undefined)
    if (sealing && (key === null || keyVersion === null)) {
      const missing = [
        ...(key === null ? ['CREDENTIALS_KEY'] : []),
        ...(keyVersion === null ? ['CREDENTIALS_KEY_VERSION'] : []),
      ]
      throw new SettingsRefusal(
        409,
        'instance_keys_missing',
        `this instance is missing ${missing.join(', ')}: run vibase-server upgrade`,
        { missing },
      )
    }
    const set: ConnectorSettingValue[] = []
    for (const d of provider.settings) {
      const value = values[d.name]
      if (value === undefined) continue
      set.push(
        d.secret
          ? { name: d.name, ...(await sealSetting(key!, keyVersion!, value, deps.randomBytes(12))) }
          : { name: d.name, value, secret: false, keyVersion: null },
      )
    }
    await port.apply({
      connector: provider.id,
      actorId: authorOf(c),
      auditId: deps.newId(),
      now: deps.clock().toISOString(),
      set,
      clear: provider.settings
        .filter((d) => !d.secret && values[d.name] === undefined && rows.some((r) => r.name === d.name))
        .map((d) => d.name),
    })
  }

  const authorOf = (c: Context<AppEnv>) => c.var.principal.actor.id
  const originOf = (c: Context<AppEnv>) => new URL(c.req.url).origin

  const index = async (c: Context<AppEnv>): Promise<Response> => {
    requireOwnerSession(c.var.principal)
    const providers = []
    for (const p of providersWithSettings(deps.installed)) providers.push(viewOf(p, await port.read(p.id), originOf(c)))
    return c.json({ providers })
  }

  const one = async (c: Context<AppEnv>): Promise<Response> => {
    requireOwnerSession(c.var.principal)
    const provider = providerOf(c)
    if (c.req.method === 'PUT') await write(c, provider)
    else if (c.req.method === 'DELETE')
      await port.delete({
        connector: provider.id,
        actorId: authorOf(c),
        auditId: deps.newId(),
        now: deps.clock().toISOString(),
      })
    return c.json(viewOf(provider, await port.read(provider.id), originOf(c)))
  }

  return { index, one }
}
