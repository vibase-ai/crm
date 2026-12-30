// [[CORE773]] D8: the open vocabularies as the code knows them, one list each, read by every schema over those values and pinned equal to the rows of
// its reference table (`vocabularies.integration.d1.test.ts`). The database opens so a new value is an INSERT; the API stays closed to a value the code
// does not know, so a new one is added here in the same change as its genesis row (genesis is frozen, so a numbered migration) and the adapter that produces it.

/** The rows of `channels`: threads, messages and interactions. */
export const CHANNELS = [
  'email',
  'form',
  'linkedin',
  'x',
  'github',
  'discord',
  'phone',
  'video',
  'in_person',
  'whatsapp',
] as const
/** The rows of `message_kinds`: messages. */
export const MESSAGE_KINDS = ['message', 'reaction'] as const
/** The rows of `interaction_kinds`: interactions. */
export const INTERACTION_KINDS = [
  'message',
  'reaction',
  'meeting',
  'call',
  'dm',
  'follow',
  'connection_request',
  'connection_accepted',
  'comment',
  'form_submission',
] as const
/**
 * The interaction kinds that can be logged ([[CORE135]] D2): every kind that does not point at a message, except `form_submission`, which is capture-only ([[API1087]] D29: the `interactions_logged_points_nowhere` CHECK is not widened, so the database admits it on a logged row and the operation refuses it). The same rule as the `interactions_logged_points_nowhere` CHECK
 * (`kind NOT IN` the message kinds), which a test holds equal on the database.
 */
export const LOGGABLE_INTERACTION_KINDS = INTERACTION_KINDS.filter(
  (kind): kind is Exclude<(typeof INTERACTION_KINDS)[number], (typeof MESSAGE_KINDS)[number] | 'form_submission'> =>
    !(MESSAGE_KINDS as readonly string[]).includes(kind) && kind !== 'form_submission',
)
/** The provider of the built-in Gmail and Google Calendar connections: the one `connection_providers` row core seeds. */
const BUILT_IN_PROVIDER = 'google'
/** The rows of `connection_providers`: connections. */
export const CONNECTION_PROVIDERS = [BUILT_IN_PROVIDER] as const
/**
 * The channels a connector may carry ([[CHN1066]] D4, 1066.37): `form` is core's own and no connector carries it; `calendar` is a connector channel and not a message channel ([[CHN1101]] D3: it is not in `CHANNELS`); `whatsapp` is both ([[CHN213]] D3). A type-level test
 * (`connector-channels.typecheck.ts`) holds `@vibase/connector`'s channel type equal to this list.
 */
export const CONNECTOR_CHANNELS = ['email', 'calendar', 'whatsapp'] as const
/** The kinds of address a connector's connections have ([[CHN213]] D5): the kit's `AddressKind`. */
export const CONNECTOR_ADDRESS_KINDS = ['email', 'phone'] as const
/** [[CHN1150]] D3: what a `host.setStatus` reason must match. The kit's `STATUS_REASON_PATTERN` is the same pattern (this package has the kit as a dev dependency only); `connector-vocabularies.test.ts` pins them equal. */
export const STATUS_REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
/** What a connection can do ([[CHN1069]] D12): the kit's `CAPABILITIES`, which the kit's own runtime list and a test here hold equal (the kit cannot be imported by `@vibase/api` at runtime). */
export const CONNECTOR_CAPABILITIES = ['capture', 'send', 'bulk_send', 'delivery_events'] as const
/** The names no connector or provider id may take ([[CHN1066]] D7, 1066.37): the built-in provider, Gmail's `connector_settings` key and core's form channel. */
export const RESERVED_PROVIDER_NAMES = [BUILT_IN_PROVIDER, 'gmail', 'form'] as const
/** The rows of `association_relations`: associations ([[CORE135]] D16). */
export const ASSOCIATION_RELATIONS = ['related_to'] as const
/** The rows of `message_categories` ([[CORE135]] D13a): what a send is, the `category` of `messages.send`. */
export const MESSAGE_CATEGORIES = ['outreach', 'service'] as const
