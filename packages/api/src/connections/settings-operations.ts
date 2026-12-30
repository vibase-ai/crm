// [[API1146]] D1-D9: a connector's settings as documented control operations on the meta surface, `connector_settings.list|get|update|delete`. They replace the root routes `/connector-settings` and `/connector-settings/<provider>`
// ([[CHN1125]], [[CHN213]] D12), and Gmail's own root route ([[CHN737]] D7-D10, [[API1147]]): the same view and write semantics, reached by OpenAPI, MCP, the CLI and the SDK, behind `connector_settings:read|write`. State is in the control-plane database, reached only through the port the composition hands
// over ([[CORE259]] D5); a write is one control batch with its audit row and emits no CRM event ([[CHN737]] D11). No answer, refusal, audit row or log line holds a secret's plaintext or sealed text (D5).
import { z } from 'zod'
import { sql } from 'kysely'
import { defineOperation, readMaybe, unit } from '@vibase/storage'
import { PUSH_PATH } from '../channels/gmail/push.js'
import { ApiError } from '../errors.js'
import type { ControlEnv, ControlOperation } from '../registry.js'
import { credentialsKeyOf } from './config.js'
import { connectorRedirectUri, publicBaseUrlOf } from './connector-oauth.js'
import { GMAIL_DEFINITION, checkGmailSettings, openSecret, sealSetting } from './connector-settings.js'
import { deploys, judgeGmailSource } from './gmail-loader.js'
import type { InstalledConnector } from './installed.js'
import { CALLBACK_PATH } from './operations.js'
import {
  SettingsRefusal,
  type ConnectorSettingRow,
  type ConnectorSettingValue,
  type ConnectorSettingsRuntime,
} from './settings-endpoint.js'

const GMAIL_ID = GMAIL_DEFINITION.connector
const plainGmail = GMAIL_DEFINITION.settings.filter((s) => !s.secret)
const secretGmail = GMAIL_DEFINITION.settings.filter((s) => s.secret)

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
      'The redirect URI to register at the provider, for a provider whose connector connects through the browser (always for gmail); null otherwise, and null over MCP when the instance has no PUBLIC_BASE_URL.',
    ),
  updated_at: z.iso.datetime({ offset: true }).nullable(),
  updated_by: z.string().nullable(),
  gmail: z
    .object({
      push: z
        .boolean()
        .describe(
          'Whether push notifications are on: the whole push trio is set and the GMAIL_SYNC binding is present.',
        ),
      problems: z
        .array(z.string())
        .describe(
          'What stops Gmail from working: the names of the missing or malformed variables or settings, never a value.',
        ),
      instance: z
        .object({ ready: z.boolean(), missing: z.array(z.string()) })
        .describe(
          'Whether the instance has the values a stored secret and a connect need (CREDENTIALS_KEY, CREDENTIALS_KEY_VERSION, OAUTH_STATE_SECRET); missing names the ones that are not.',
        ),
      push_endpoint: z
        .string()
        .nullable()
        .describe(
          'The push endpoint for the Pub/Sub push subscription; null over MCP when the instance has no PUBLIC_BASE_URL.',
        ),
      connections: z
        .number()
        .int()
        .describe('The organisation’s Gmail connections that are not disconnected, whatever their status.'),
      usable: z
        .record(z.string(), z.boolean())
        .describe(
          'By secret name: whether the stored secret can be opened with this instance’s encryption key; false when it is not set or was stored under another key.',
        ),
    })
    .optional()
    .describe('Present on the gmail entry only.'),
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
  confirm_reconnect: z
    .boolean()
    .optional()
    .describe(
      'gmail only: confirms a change of the Google client while mailboxes are connected, which each then have to reconnect.',
    ),
})
const deleteQuery = z.object({
  confirm_reconnect: z
    .string()
    .optional()
    .describe(
      'gmail only: send true to confirm removing the settings while mailboxes are connected; they stop syncing and resume when the same client is set again.',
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

/** The organisation's Gmail connections that are not disconnected, whatever their status ([[CHN737]] D8); a read of the CRM database, never by the store. */
const countGmailConnections = defineOperation<number>({
  name: 'connector_settings.count_connections',
  mutates: false,
  reads: (qc) => ({
    counted: readMaybe(
      qc.db
        .selectFrom('connections')
        .select(sql<number>`count(*)`.as('n'))
        .where('connections.provider', '=', 'google')
        .where('connections.deleted_at', 'is', null),
    ),
  }),
  build: (found) =>
    unit({ steps: [], events: [], decode: () => Number((found.maybe('counted') as { n?: unknown } | null)?.n ?? 0) }),
})

/** What each write does to the connected mailboxes ([[CHN737]] D10, 749.1): another client strands their tokens; a removal leaves them to resume under the same client. */
const AFTER_CHANGE = {
  client: 'will each have to be reconnected',
  removal: 'will stop syncing and resume when the same client is set again',
}
const connectionsExist = (count: number, after: keyof typeof AFTER_CHANGE) =>
  new SettingsRefusal(
    409,
    'connections_exist',
    `${count} connected mailbox(es) ${AFTER_CHANGE[after]}: confirm with confirm_reconnect`,
    { connections: count },
  )

/** The names of the instance values a stored secret and a connect need that are absent or malformed ([[CHN737]] D8), never a value. */
function missingInstanceValues(env: Record<string, string | undefined>): string[] {
  const { key, keyVersion } = credentialsKeyOf(env)
  return [
    ...(key === null ? ['CREDENTIALS_KEY'] : []),
    ...(keyVersion === null ? ['CREDENTIALS_KEY_VERSION'] : []),
    ...(env.OAUTH_STATE_SECRET?.trim() ? [] : ['OAUTH_STATE_SECRET']),
  ]
}

/** Gmail's entry ([[API1147]] D10): the common entry from whichever source is in force, and the `gmail` object. A secret is only set and usable, and a row stored sealed under a plain name is never shown. */
async function gmailEntryOf(
  rt: ConnectorSettingsRuntime,
  syncBound: boolean,
  connections: number,
  origin: string | undefined,
): Promise<Entry> {
  const { env } = rt
  const deployment = deploys(env)
  const rows = deployment ? [] : await rt.port.read(GMAIL_ID)
  const load = await judgeGmailSource(env, deployment ? { kind: 'deployment' } : { kind: 'database', rows }, {
    syncBound,
  })
  const { key, keyVersion } = credentialsKeyOf(env)
  const usable: Record<string, boolean> = {}
  const settings: Entry['settings'] = []
  for (const d of GMAIL_DEFINITION.settings) {
    const row = rows.find((r) => r.name === d.name)
    if (!d.secret) {
      const value = deployment ? env[d.env]?.trim() || null : row && !row.secret ? row.value : null
      settings.push({
        name: d.name,
        secret: false,
        required: d.required,
        set: deployment ? value !== null : row !== undefined,
        value,
      })
      continue
    }
    const set = deployment ? Boolean(env[d.env]?.trim()) : row !== undefined
    usable[d.name] = deployment ? set : row?.secret ? 'value' in (await openSecret(key, keyVersion, row)) : false
    settings.push({ name: d.name, secret: true, required: d.required, set, value: null })
  }
  const latest = rows.reduce<ConnectorSettingRow | undefined>(
    (a, r) => (a === undefined || r.updatedAt > a.updatedAt ? r : a),
    undefined,
  )
  const missing = missingInstanceValues(env)
  const base = publicBaseUrlOf(env) ?? origin ?? null
  return {
    provider: GMAIL_ID,
    connectors: [GMAIL_ID],
    source: deployment ? 'deployment' : 'database',
    configured: load.config !== null,
    settings,
    redirect_uri: base !== null ? `${base}${CALLBACK_PATH}` : null,
    updated_at: latest?.updatedAt ?? null,
    updated_by: latest?.updatedBy ?? null,
    gmail: {
      push: load.pushOn,
      problems: [...new Set([...load.problems, ...load.pushProblems])],
      instance: { ready: missing.length === 0, missing },
      push_endpoint: base !== null ? `${base}${PUSH_PATH}` : null,
      connections,
      usable,
    },
  }
}

export function connectorSettingsOperations(
  runtime: ConnectorSettingsRuntime | null,
  installed: readonly InstalledConnector[],
  options: { syncBound: boolean },
): ControlOperation[] {
  const base = {
    kind: 'control' as const,
    surface: 'meta' as const,
    tags: ['connector_settings'],
    validation: 'adapter' as const,
  }
  const connectionsOf = (env: ControlEnv) => env.read(countGmailConnections)
  const gmailEntry = async (rt: ConnectorSettingsRuntime, env: ControlEnv, origin: string | undefined) =>
    gmailEntryOf(rt, options.syncBound, await connectionsOf(env), origin)
  /** `confirm_reconnect` is Gmail's: a kit provider's connections are not stranded by its settings ([[API1147]] D10). */
  const kitOnly = (confirm: unknown) => {
    if (confirm !== undefined)
      throw new ApiError(400, 'validation_error', 'confirm_reconnect applies to the gmail provider only')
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

  /**
   * Gmail's update, [[CHN737]] D9 under a patch ([[API1146]] D6): the refusals come before the one write, in order: unknown names, the deployment's variables, the instance values, the checks of the whole
   * set (the stored values merged with the sent ones), the connections. Answers the connections it counted.
   */
  async function updateGmail(
    rt: ConnectorSettingsRuntime,
    env: ControlEnv,
    body: z.infer<typeof updateBody>,
  ): Promise<number> {
    const unknown = [
      ...Object.keys(body.settings ?? {}).filter((n) => !plainGmail.some((d) => d.name === n)),
      ...Object.keys(body.secrets ?? {}).filter((n) => !secretGmail.some((d) => d.name === n)),
    ]
    if (unknown.length > 0) throw new ApiError(400, 'validation_error', `unknown setting: ${unknown.join(', ')}`)
    if (deploys(rt.env))
      throw new ApiError(409, 'set_by_deployment', "Gmail is set by this deployment's variables, which win")
    const missing = missingInstanceValues(rt.env)
    if (missing.length > 0)
      throw new SettingsRefusal(
        409,
        'instance_keys_missing',
        `this instance is missing ${missing.join(', ')}: run vibase-server upgrade`,
        { missing },
      )
    const rows = await rt.port.read(GMAIL_ID)
    // The values the settings would hold afterwards, trimmed as `setup` stores them: a stored plain value stays unless the patch names it (null or blank clears it); a secret is only ever replaced.
    const values: Record<string, string | undefined> = {}
    const sent = new Map<string, string>()
    const clearing = new Set<string>()
    for (const d of plainGmail) {
      const stored = rows.find((r) => r.name === d.name && !r.secret)?.value
      if (d.name in (body.settings ?? {})) {
        const value = body.settings![d.name]
        if (typeof value === 'string' && value.trim() !== '') sent.set(d.name, (values[d.name] = value.trim()))
        else clearing.add(d.name)
      } else if (stored !== undefined) values[d.name] = stored
    }
    for (const d of secretGmail) {
      const value = body.secrets?.[d.name]
      if (typeof value === 'string' && value.trim() !== '') sent.set(d.name, (values[d.name] = value.trim()))
    }
    const problems = checkGmailSettings(values, { secretStored: rows.some((r) => r.name === 'client_secret') })
    if (problems.length > 0)
      throw new SettingsRefusal(
        400,
        'validation_error',
        `invalid connector settings: ${problems.map((p) => p.setting).join(', ')}`,
        { details: problems },
      )
    const connections = await connectionsOf(env)
    const storedClient = rows.find((r) => r.name === 'client_id' && !r.secret)?.value
    if (
      storedClient !== undefined &&
      storedClient !== values.client_id &&
      connections > 0 &&
      body.confirm_reconnect !== true
    )
      throw connectionsExist(connections, 'client')
    const { key, keyVersion } = credentialsKeyOf(rt.env)
    const set: ConnectorSettingValue[] = []
    for (const d of GMAIL_DEFINITION.settings) {
      const value = sent.get(d.name)
      if (value === undefined) continue
      set.push(
        d.secret
          ? { name: d.name, ...(await sealSetting(key!, keyVersion!, value, env.randomBytes(12))) }
          : { name: d.name, value, secret: false, keyVersion: null },
      )
    }
    const clear = [...clearing].filter((name) => rows.some((r) => r.name === name))
    if (set.length > 0 || clear.length > 0) {
      await rt.port.apply({
        connector: GMAIL_ID,
        actorId: env.actor.id,
        auditId: env.newId(),
        now: env.now.toISOString(),
        set,
        clear,
      })
      rt.invalidate()
    }
    return connections
  }

  /** Gmail's delete, [[CHN737]] D10: allowed under the deployment source too (it only clears stale rows there); the connections must be confirmed first. */
  async function deleteGmail(
    rt: ConnectorSettingsRuntime,
    env: ControlEnv,
    confirm: string | undefined,
  ): Promise<number> {
    const connections = await connectionsOf(env)
    if (connections > 0 && confirm !== 'true') throw connectionsExist(connections, 'removal')
    if ((await rt.port.read(GMAIL_ID)).length > 0) {
      await rt.port.delete({
        connector: GMAIL_ID,
        actorId: env.actor.id,
        auditId: env.newId(),
        now: env.now.toISOString(),
      })
      rt.invalidate()
    }
    return connections
  }

  return [
    {
      ...base,
      name: 'connector_settings.list',
      summary: 'List the installed connectors’ settings',
      description:
        'Owners, and agents an owner granted connector_settings:read. Gmail’s entry (provider gmail) comes first, then one entry per installed provider that declares settings, sorted by provider id: which connectors use it, each setting’s name and whether it is secret, required and set, a plain setting’s value, whether every required setting is set (configured), and the redirect URI to register at the provider when its connector connects through the browser. A secret is never shown: set says whether it is stored. Gmail’s entry also carries the gmail object (push, problems, instance, push_endpoint, connections, usable); a kit provider’s has none. Not paged: there is one entry per provider. Answers 501 provider_not_configured when the deployment has no control-plane database.',
      method: 'get',
      path: '/connector-settings',
      scope: { resource: 'connector_settings', action: 'read' },
      response: { status: 200, schema: z.object({ data: z.array(entry) }) },
      run: async (env, input) => {
        const rt = needsStore(runtime)
        const data: Entry[] = [await gmailEntry(rt, env, input.origin)]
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
        'Owners, and agents an owner granted connector_settings:read. The entry connector_settings.list gives for one provider id. A secret is never shown. The id gmail is Gmail’s entry, with the gmail object. An id that is not gmail or an installed provider with settings answers 404 not_found.',
      method: 'get',
      path: '/connector-settings/{provider}',
      scope: { resource: 'connector_settings', action: 'read' },
      request: { params },
      response: { status: 200, schema: entry },
      run: async (env, input) => {
        const rt = needsStore(runtime)
        if (input.params.provider === GMAIL_ID) return gmailEntry(rt, env, input.origin)
        const provider = providerOf(input.params.provider)
        return entryOf(provider, await rt.port.read(provider.id), rt, input.origin)
      },
    },
    {
      ...base,
      name: 'connector_settings.update',
      summary: 'Change one provider’s settings',
      description:
        'Owners only (connector_settings:write cannot be granted to an agent or a delegated client). A patch: settings and secrets left out are unchanged; a plain setting sent null or blank is cleared; a secret sent blank is unchanged (delete clears it); values are stored trimmed and secrets are stored encrypted with the instance’s encryption secret. Refused before anything is written: 400 validation_error for an unknown setting name or a body of the wrong shape, 400 validation_error with details naming each setting that is required and neither sent nor stored or that the connector’s own check refuses, 409 instance_keys_missing with missing when a secret is sent and the instance has no CREDENTIALS_KEY. One write, recorded in the audit log (audit.list, needs audit:read) with the setting names and never a value. Gmail (provider gmail) also refuses, in this order and before anything is written: 409 set_by_deployment when the Worker’s Gmail variables set it, 409 instance_keys_missing (also naming OAUTH_STATE_SECRET), 400 validation_error with details from Gmail’s own checks of the stored values merged with the sent ones (the three push settings go together), and 409 connections_exist with the count of mailboxes when the client_id changes, until the body carries confirm_reconnect true. Answers the entry. From the CLI pass the body with --data @file or --data @- so a secret is not on the command line.',
      method: 'patch',
      path: '/connector-settings/{provider}',
      scope: { resource: 'connector_settings', action: 'write' },
      request: { params, body: updateBody },
      response: { status: 200, schema: entry },
      run: async (env, input) => {
        const rt = needsStore(runtime)
        const body = input.body as z.infer<typeof updateBody>
        if (input.params.provider === GMAIL_ID) {
          const connections = await updateGmail(rt, env, body)
          return gmailEntryOf(rt, options.syncBound, connections, input.origin)
        }
        kitOnly(body.confirm_reconnect)
        const provider = providerOf(input.params.provider)
        await update(rt, env, provider, body)
        return entryOf(provider, await rt.port.read(provider.id), rt, input.origin)
      },
    },
    {
      ...base,
      name: 'connector_settings.delete',
      summary: 'Remove one provider’s settings',
      description:
        'Owners only. Removes every stored setting of the provider, secrets included: its connectors stop working until the settings are saved again. Answers the entry with nothing set. A provider with nothing stored changes nothing and writes no audit row. Gmail (provider gmail) is refused with 409 connections_exist and the count while mailboxes are connected, until the query carries confirm_reconnect=true (they stop syncing and resume when the same client is set again); it is allowed under the deployment source, where it only clears stale rows. One write, recorded in the audit log with the setting names removed.',
      method: 'delete',
      path: '/connector-settings/{provider}',
      scope: { resource: 'connector_settings', action: 'write' },
      request: { params, query: deleteQuery },
      response: { status: 200, schema: entry },
      run: async (env, input) => {
        const rt = needsStore(runtime)
        const confirm = (input.query as z.infer<typeof deleteQuery> | undefined)?.confirm_reconnect
        if (input.params.provider === GMAIL_ID) {
          const connections = await deleteGmail(rt, env, confirm)
          return gmailEntryOf(rt, options.syncBound, connections, input.origin)
        }
        kitOnly(confirm)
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
