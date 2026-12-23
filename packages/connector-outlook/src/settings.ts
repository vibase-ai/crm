import type { SettingDefinition } from '@vibase/connector'

// [[CHN211]] D12: the provider `microsoft`'s settings, stored sealed by provider and set through the owner's settings route. Every refusal names the setting and never the value.
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i
const KEYWORDS = ['common', 'organizations', 'consumers']

export const DEFAULT_TENANT = 'common'

export const microsoftSettings: readonly SettingDefinition[] = [
  {
    name: 'client_id',
    required: true,
    check: (value) =>
      GUID.test(value) ? undefined : 'client_id must be the application (client) ID of the app registration, a GUID',
  },
  { name: 'client_secret', secret: true, required: true },
  {
    name: 'tenant',
    check: (value) =>
      KEYWORDS.includes(value) || GUID.test(value) || DOMAIN.test(value)
        ? undefined
        : 'tenant must be common, organizations, consumers, a tenant ID (a GUID) or a domain name',
  },
]

/** The tenant the sign-in and the token endpoint go to: the stored one, else `common` (work, school and personal accounts). */
export const tenantOf = (settings: Readonly<Record<string, string>>): string => {
  const tenant = settings.tenant?.trim()
  return tenant ? tenant : DEFAULT_TENANT
}
