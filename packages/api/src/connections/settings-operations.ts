// [[API1146]] D1-D9: a connector's settings as documented control operations on the meta surface, `connector_settings.list|get|update|delete`. They replace the root routes `/connector-settings` and `/connector-settings/<provider>`
// ([[CHN1125]], [[CHN213]] D12): the same view and write semantics, reached by OpenAPI, MCP, the CLI and the SDK, behind `connector_settings:read|write`. State is in the control-plane database, reached only through the port the composition hands
// over ([[CORE259]] D5); a write is one control batch with its audit row and emits no CRM event ([[CHN737]] D11). No answer, refusal, audit row or log line holds a secret's plaintext or sealed text (D5).
import { z } from 'zod'
import { ApiError } from '../errors.js'
import type { ControlEnv, ControlOperation } from '../registry.js'
import { credentialsKeyOf } from './config.js'
import { connectorRedirectUri, publicBaseUrlOf } from './connector-oauth.js'
import { sealSetting } from './connector-settings.js'
import type { InstalledConnector } from './installed.js'
import {
  GMAIL_SETTINGS_PATH,
  SettingsRefusal,
  type ConnectorSettingRow,
  type ConnectorSettingValue,
  type ConnectorSettingsRuntime,
} from './settings-endpoint.js'

const GMAIL_ID = GMAIL_SETTINGS_PATH.slice(GMAIL_SETTINGS_PATH.lastIndexOf('/') + 1)

type Definition = NonNullable<InstalledConnector['provider']['settings']>[number]
interface KitProvider {
  id: string
  settings: readonly Definition[]
  connectors: string[]
  /** Whether an installed connector of the provider connects through the browser: the owner then registers the redirect URI at the provider ([[CHN211]] D12). */
  oauth: boolean
}

/** The installed kit providers that declare settings, with the connectors that use each, sorted by id. Gmail's id is never one: its entry is Gmail's own ([[API1147]]). */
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

const settingView = z.object({
  name: z.string(),
  secret: z.boolean().describe('A secret is write-only: its value is never shown.'),
  required: z.boolean(),
  set: z.boolean().describe('Whether a value is stored.'),
  value: z
    .string()
    .nullable()
    .describe('A plain setting’s stored value; null for a secret and for a setting that is not set.'),
})
const entry = z.object({
  provider: z.string().describe('The provider id: the {provider} of get, update and delete.'),
  connectors: z.array(z.string()).describe('The installed connectors that use this provider’s settings, sorted.'),
  source: z.enum(['database', 'deployment']).describe('Where the settings come from: database for every kit provider.'),
  configured: z.boolean().describe('Whether every required setting is set.'),
  settings: z.array(settingView),
  redirect_uri: z
    .string()
    .nullable()
    .describe(
      'The redirect URI to register at the provider, for a provider whose connector connects through the browser; null otherwise, and null over MCP when the instance has no PUBLIC_BASE_URL.',
    ),
  updated_at: z.iso.datetime({ offset: true }).nullable(),
  updated_by: z.string().nullable(),
})
type Entry = z.infer<typeof entry>
const params = z.object({
  provider: z.string().min(1).max(200).describe('A provider id, as listed by connector_settings.list'),
})
const updateBody = z.strictObject({
  settings: z
    .record(z.string(), z.string().nullable())
    .optional()
    .describe('Plain settings by name. A name left out is unchanged; null or blank clears it; values are trimmed.'),
  secrets: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Secret settings by name, stored encrypted. A name left out or sent blank is unchanged (a secret is cleared only by delete).',
    ),
})

const notFound = () => new ApiError(404, 'not_found', 'not found')
const needsStore = (runtime: ConnectorSettingsRuntime | null): ConnectorSettingsRuntime => {
  if (!runtime)
    throw new ApiError(
      501,
      'provider_not_configured',
      'connector settings are held in the control-plane database, which this deployment does not have',
    )
  return runtime
}

/** One provider's entry: its definitions, with a secret only as set and a plain value as stored; a row sealed under a plain name is never shown. */
function entryOf(
  provider: KitProvider,
  rows: readonly ConnectorSettingRow[],
  runtime: ConnectorSettingsRuntime,
  origin: string | undefined,
): Entry {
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
  const base = publicBaseUrlOf(runtime.env) ?? origin ?? null
  return {
    provider: provider.id,
    connectors: provider.connectors,
    source: 'database',
    configured: settings.every((s) => !s.required || s.set),
    settings,
    redirect_uri: provider.oauth && base !== null ? connectorRedirectUri(base, provider.id) : null,
    updated_at: latest?.updatedAt ?? null,
    updated_by: latest?.updatedBy ?? null,
  }
}

export function connectorSettingsOperations(
  runtime: ConnectorSettingsRuntime | null,
  installed: readonly InstalledConnector[],
): ControlOperation[] {
  const base = {
    kind: 'control' as const,
    surface: 'meta' as const,
    tags: ['connector_settings'],
    validation: 'adapter' as const,
  }
  const providerOf = (id: unknown): KitProvider => {
    const found = providersWithSettings(installed).find((p) => p.id === id)
    if (!found) throw notFound()
    return found
  }

  /** The one write of an update: validated whole against the stored rows, then a single control batch (D6, D8). Nothing changes when there is nothing to change. */
  async function update(
    rt: ConnectorSettingsRuntime,
    env: ControlEnv,
    provider: KitProvider,
    body: z.infer<typeof updateBody>,
  ): Promise<void> {
    const rows = await rt.port.read(provider.id)
    const plain = new Map(provider.settings.filter((d) => !d.secret).map((d) => [d.name, d]))
    const secret = new Map(provider.settings.filter((d) => d.secret).map((d) => [d.name, d]))
    const unknown = [
      ...Object.keys(body.settings ?? {}).filter((n) => !plain.has(n)),
      ...Object.keys(body.secrets ?? {}).filter((n) => !secret.has(n)),
    ]
    if (unknown.length > 0) throw new ApiError(400, 'validation_error', `unknown setting: ${unknown.join(', ')}`)
    // Values are stored trimmed. A plain setting sent null or blank is cleared; a secret sent blank, and any setting left out, is unchanged.
    const sent = new Map<string, string>()
    /** The plain settings this patch empties, stored or not. */
    const clearing = new Set<string>()
    for (const [name, value] of Object.entries(body.settings ?? {})) {
      if (typeof value === 'string' && value.trim() !== '') sent.set(name, value.trim())
      else clearing.add(name)
    }
    for (const [name, value] of Object.entries(body.secrets ?? {}))
      if (value.trim() !== '') sent.set(name, value.trim())
    const cleared = [...clearing].filter((name) => rows.some((r) => r.name === name))
    const problems: { setting: string; message: string }[] = []
    for (const d of provider.settings) {
      const value = sent.get(d.name)
      if (value === undefined) {
        const kept = rows.some((r) => r.name === d.name) && !clearing.has(d.name)
        if (d.required && !kept) problems.push({ setting: d.name, message: `${d.name}: is required` })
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
    const { key, keyVersion } = credentialsKeyOf(rt.env)
    const sealing = provider.settings.some((d) => d.secret && sent.has(d.name))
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
      const value = sent.get(d.name)
      if (value === undefined) continue
      set.push(
        d.secret
          ? { name: d.name, ...(await sealSetting(key!, keyVersion!, value, env.randomBytes(12))) }
          : { name: d.name, value, secret: false, keyVersion: null },
      )
    }
    if (set.length === 0 && cleared.length === 0) return
    await rt.port.apply({
      connector: provider.id,
      actorId: env.actor.id,
      auditId: env.newId(),
      now: env.now.toISOString(),
      set,
      clear: cleared,
    })
  }

  return [
    {
      ...base,
      name: 'connector_settings.list',
      summary: 'List the installed connectors’ settings',
      description:
        'Owners, and agents an owner granted connector_settings:read. One entry per installed provider that declares settings, sorted by provider id: which connectors use it, each setting’s name and whether it is secret, required and set, a plain setting’s value, whether every required setting is set (configured), and the redirect URI to register at the provider when its connector connects through the browser. A secret is never shown: set says whether it is stored. Not paged: there is one entry per provider. Answers 501 provider_not_configured when the deployment has no control-plane database.',
      method: 'get',
      path: '/connector-settings',
      scope: { resource: 'connector_settings', action: 'read' },
      response: { status: 200, schema: z.object({ data: z.array(entry) }) },
      run: async (_env, input) => {
        const rt = needsStore(runtime)
        const data: Entry[] = []
        for (const p of providersWithSettings(installed))
          data.push(entryOf(p, await rt.port.read(p.id), rt, input.origin))
        return { data }
      },
    },
    {
      ...base,
      name: 'connector_settings.get',
      summary: 'Read one provider’s settings',
      description:
        'Owners, and agents an owner granted connector_settings:read. The entry connector_settings.list gives for one provider id. A secret is never shown. An id that is not an installed provider with settings answers 404 not_found.',
      method: 'get',
      path: '/connector-settings/{provider}',
      scope: { resource: 'connector_settings', action: 'read' },
      request: { params },
      response: { status: 200, schema: entry },
      run: async (_env, input) => {
        const rt = needsStore(runtime)
        const provider = providerOf(input.params.provider)
        return entryOf(provider, await rt.port.read(provider.id), rt, input.origin)
      },
    },
    {
      ...base,
      name: 'connector_settings.update',
      summary: 'Change one provider’s settings',
      description:
        'Owners only (connector_settings:write cannot be granted to an agent or a delegated client). A patch: settings and secrets left out are unchanged; a plain setting sent null or blank is cleared; a secret sent blank is unchanged (delete clears it); values are stored trimmed and secrets are stored encrypted with the instance’s encryption secret. Refused before anything is written: 400 validation_error for an unknown setting name or a body of the wrong shape, 400 validation_error with details naming each setting that is required and neither sent nor stored or that the connector’s own check refuses, 409 instance_keys_missing with missing when a secret is sent and the instance has no CREDENTIALS_KEY. One write, recorded in the audit log (audit.list, needs audit:read) with the setting names and never a value. Answers the entry. From the CLI pass the body with --data @file or --data @- so a secret is not on the command line.',
      method: 'patch',
      path: '/connector-settings/{provider}',
      scope: { resource: 'connector_settings', action: 'write' },
      request: { params, body: updateBody },
      response: { status: 200, schema: entry },
      run: async (env, input) => {
        const rt = needsStore(runtime)
        const provider = providerOf(input.params.provider)
        await update(rt, env, provider, input.body as z.infer<typeof updateBody>)
        return entryOf(provider, await rt.port.read(provider.id), rt, input.origin)
      },
    },
    {
      ...base,
      name: 'connector_settings.delete',
      summary: 'Remove one provider’s settings',
      description:
        'Owners only. Removes every stored setting of the provider, secrets included: its connectors stop working until the settings are saved again. Answers the entry with nothing set. A provider with nothing stored changes nothing and writes no audit row. One write, recorded in the audit log with the setting names removed.',
      method: 'delete',
      path: '/connector-settings/{provider}',
      scope: { resource: 'connector_settings', action: 'write' },
      request: { params },
      response: { status: 200, schema: entry },
      run: async (env, input) => {
        const rt = needsStore(runtime)
        const provider = providerOf(input.params.provider)
        if ((await rt.port.read(provider.id)).length > 0)
          await rt.port.delete({
            connector: provider.id,
            actorId: env.actor.id,
            auditId: env.newId(),
            now: env.now.toISOString(),
          })
        return entryOf(provider, await rt.port.read(provider.id), rt, input.origin)
      },
    },
  ]
}
