import { enqueuedOperation } from '../executions/enqueue.js'
import { isPhoneRecipient, RECIPIENTS_REQUIRED, recipientCountOk, sendInput } from './send-input.js'
import { CONNECTOR_CHANNELS } from '../vocabularies.js'
import { sql, type SqlBool } from 'kysely'
import { defineOperation, memberOf, readAll, readMaybe, unit, type QueryContext, type Row } from '@vibase/storage'
import { addressKindOf, type InstalledConnector } from '../connections/installed.js'
import type { Authorisation, PrepareContext } from '../registry.js'
import type { PreparedEnv } from '../storage/definition.js'
import { ApiError } from '../errors.js'

export function requireReplyRead(env: PreparedEnv, args: Record<string, unknown>): void {
  if (args.mode === 'reply' && !env.scopes.has({ resource: 'messages', action: 'read' }))
    throw new ApiError(403, 'insufficient_scope', 'requires messages:read')
}
export const SEND_GRANTS = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
]
export function sendConnectionQuery(id: string) {
  return sql<Row>`select c.id, c.identity_id, c.owner_id, c.account_id, c.updated_at, c.granted_scopes, i.value as mailbox
    from connections c join identities i on i.id=c.identity_id
    where c.id=${id} and c.provider='google' and c.status='active' and c.deleted_at is null
      and i.kind='email' and i.own=1 and i.deleted_at is null
      and exists(select 1 from json_each(c.granted_scopes) where value=${SEND_GRANTS[0]})
      and exists(select 1 from json_each(c.granted_scopes) where value=${SEND_GRANTS[1]})`
}
/**
 * [[CHN1071]] D21, [[CHN1124]] D9: a connector's connection that can send: live, `active`, with a connector, holding `send` and its own identity (an `email` address, or a `phone` number for a direct-message connector: its kind is
 * selected). Whether the connector is installed, carries the channel and has that kind of address is the caller's check (it is not in the database); the row is pinned by the guard like the Gmail one.
 */
export function connectorSendQuery(id: string) {
  return sql<Row>`select c.id, c.identity_id, c.owner_id, c.account_id, c.updated_at, c.granted_scopes, c.connector, c.capabilities, i.value as mailbox, i.kind as address_kind
    from connections c join identities i on i.id=c.identity_id
    where c.id=${id} and c.connector is not null and c.status='active' and c.deleted_at is null
      and i.own=1 and i.deleted_at is null
      and exists(select 1 from json_each(c.capabilities) where value='send')`
}
/** The channel of a thread. */
export const threadChannelQuery = (thread: string) => sql<Row>`select channel from threads where id=${thread}`
/**
 * [[CHN1124]] D9, decision 2: the counterpart of a direct-message reply: the live `phone` identities among the participants of the thread's messages on this connection, the connection's own identity excepted, each with the contact
 * it belongs to and whether that contact is flagged do-not-contact. A reply has one; none or several is `409 no_counterpart`.
 */
export function counterpartQuery(connection: string, thread: string) {
  return sql<Row>`select distinct i.id as identity_id, i.value as value, i.contact_id as contact_id, i.updated_at as updated_at,
      exists(select 1 from contacts ct where ct.id=i.contact_id and ct.deleted_at is null and ct.do_not_contact=1) as flagged
    from messages m join interactions n on n.message_id=m.id
      join interaction_participants p on p.interaction_id=n.id
      join identities i on i.id=p.identity_id
    where m.thread_id=${thread} and m.kind='message' and m.retracted_at is null
      and exists(select 1 from message_sources s where s.message_id=m.id and s.connection_id=${connection})
      and i.kind='phone' and i.deleted_at is null
      and i.id <> (select c.identity_id from connections c where c.id=${connection})`
}
export function sendAnchorQuery(connection: string, thread: string) {
  return sql<Row>`select m.id as message_id,m.external_id,s.id as source_id,s.provider_message_id,s.provider_thread_id,m.occurred_at
    from messages m join message_sources s on s.message_id=m.id
    where m.thread_id=${thread} and m.kind='message' and m.retracted_at is null and s.connection_id=${connection}
      and exists(select 1 from thread_sources t where t.thread_id=m.thread_id and t.connection_id=s.connection_id and t.provider_thread_id=s.provider_thread_id)
    order by m.occurred_at desc,m.id desc limit 1`
}

/**
 * [[CORE135]] D13: the addresses whose live `email` identity belongs to a live contact with `do_not_contact`. `memberOf` binds the list as one value (D1
 * allows 100 parameters a statement); the addresses are compared as stored, both sides lower-case already.
 */
export function flaggedRecipientsQuery(qc: QueryContext, addresses: readonly string[]) {
  return qc.db
    .selectFrom('identities')
    .innerJoin('contacts', 'contacts.id', 'identities.contact_id')
    .select('identities.value as address')
    .where('identities.kind', '=', 'email')
    .where(memberOf(qc, 'identities', 'value', addresses))
    .where('identities.deleted_at', 'is', null)
    .where('contacts.deleted_at', 'is', null)
    .where('contacts.do_not_contact', '=', 1)
}
const recipientsOf = (args: Record<string, unknown>): string[] =>
  [args.to, args.cc, args.bcc].flatMap((list) => (list ?? []) as string[])

/** The message channels a connector can carry: every connector channel but `calendar`. */
const MESSAGE_CHANNELS: readonly string[] = CONNECTOR_CHANNELS.filter((c) => c !== 'calendar')
/** How a direct-message channel is named to a person ("a WhatsApp reply"). */
const CHANNEL_LABEL: Readonly<Record<string, string>> = { whatsapp: 'WhatsApp' }
const labelOf = (channel: string): string => CHANNEL_LABEL[channel] ?? channel
const doNotContact = (addresses: readonly string[]) =>
  new ApiError(
    409,
    'recipient_do_not_contact',
    `do not contact: ${addresses.join(', ')}. A message that is not outreach takes category: service`,
  )

async function authorise(
  connectors: readonly InstalledConnector[],
  env: PreparedEnv,
  args: Record<string, unknown>,
  ctx: PrepareContext,
): Promise<Authorisation> {
  requireReplyRead(env, args)
  const id = String(args.connection_id)
  const google = sendConnectionQuery(id)
  const connector = connectorSendQuery(id)
  const reply = args.mode === 'reply'
  const thread = reply ? String(args.thread_id) : null
  const anchor = thread ? sendAnchorQuery(id, thread) : null
  // [[CHN1124]] D9: a reply reads its thread's channel and its counterpart in the same unit as the connection and the anchor.
  const counterpart = thread ? counterpartQuery(id, thread) : null
  // [[CORE135]] D13: every category but `service` is checked, so a category this code does not know is refused to a flagged contact, never let through.
  const recipients = recipientsOf(args)
  const checked = args.category !== 'service'
  const planned = await ctx.read(
    defineOperation<{
      google: Row | null
      connector: Row | null
      anchor: Row | null
      thread: Row | null
      counterparts: readonly Row[]
      flagged: readonly Row[]
    }>({
      name: 'messages.send.authorise',
      mutates: false,
      reads: (qc) => ({
        google: readMaybe(google.compile(qc.db)),
        connector: readMaybe(connector.compile(qc.db)),
        ...(anchor ? { anchor: readMaybe(anchor.compile(qc.db)) } : {}),
        ...(thread ? { thread: readMaybe(threadChannelQuery(thread).compile(qc.db)) } : {}),
        ...(counterpart ? { counterparts: readAll(counterpart.compile(qc.db)) } : {}),
        ...(checked ? { flagged: readAll(flaggedRecipientsQuery(qc, recipients)) } : {}),
      }),
      build: (found) =>
        unit({
          steps: [],
          events: [],
          decode: () => ({
            google: found.maybe('google'),
            connector: found.maybe('connector'),
            anchor: anchor ? found.maybe('anchor') : null,
            thread: thread ? found.maybe('thread') : null,
            counterparts: counterpart ? found.all('counterparts') : [],
            flagged: found.all('flagged'),
          }),
        }),
    }),
  )
  // The thread's channel: `email` for a new send, and for a thread this code cannot read (the anchor answers for it below).
  const channel = reply ? String(planned.thread?.channel ?? 'email') : 'email'
  // A connector's connection counts only when its connector is installed now and has the kind of address the connection's own identity is (D21, D9); the answer for anything else is today's code.
  const installed = planned.connector
    ? connectors.find(
        (i) => i.id === planned.connector!.connector && addressKindOf(i) === planned.connector!.address_kind,
      )
    : undefined
  const c = planned.google ?? (installed ? planned.connector : null)
  const connection = planned.google ? google : connector
  if (!c) throw new ApiError(409, 'connection_cannot_send', 'connection cannot send')
  // A thread this connection never captured has no anchor on it, whatever its connector carries (a Gmail or email connection on a WhatsApp thread).
  if (anchor && !planned.anchor)
    throw new ApiError(409, 'no_sendable_connection', 'thread has no sendable anchor on this connection')
  // The connector carries the thread's channel (a new send: a message channel), else the connection cannot send it (D9).
  if (
    installed &&
    !(reply ? installed.channels?.includes(channel) : installed.channels?.some((ch) => MESSAGE_CHANNELS.includes(ch)))
  )
    throw new ApiError(409, 'connection_cannot_send', 'connection cannot send')
  // D10: a new send starts a conversation, which a direct-message connection cannot do yet.
  if (!reply && installed && !installed.channels?.includes('email'))
    throw new ApiError(
      422,
      'template_required',
      `starting a ${labelOf(installed.channels?.find((ch) => MESSAGE_CHANNELS.includes(ch)) ?? 'direct-message')} conversation, or replying after 24 hours, needs an approved template, which Vibase does not send yet`,
    )
  const direct = reply && channel !== 'email'
  // Decision 3: the recipients by the thread's channel, then the counterpart, then do-not-contact. An email reply keeps the schema's rule and message (a new send's is in the schema).
  if (direct) {
    if (recipients.length > 0)
      throw new ApiError(
        422,
        'recipients_not_allowed',
        `a ${labelOf(channel)} reply goes to the conversation; send no recipients`,
      )
  } else {
    // [[CHN1151]] D3: an email send takes addresses only; a phone in `to` is the email rule's refusal, after the connection, anchor and channel and before the count, the counterpart and do-not-contact.
    if (((args.to ?? []) as string[]).some(isPhoneRecipient))
      throw new ApiError(400, 'validation_error', 'Invalid email address')
    if (reply && !recipientCountOk(args)) throw new ApiError(400, 'validation_error', RECIPIENTS_REQUIRED)
  }
  // D9, decision 2: the one other participant the reply goes to.
  const other = direct ? (planned.counterparts.length === 1 ? planned.counterparts[0]! : null) : null
  if (direct && !other)
    throw new ApiError(409, 'no_counterpart', 'the thread has no single other participant to reply to')
  // After the connection and the anchor (853.2). The message names addresses only: the sender may not hold contacts:read.
  if (other) {
    if (checked && Number(other.flagged) === 1) throw doNotContact([String(other.value)])
  } else if (planned.flagged.length > 0) {
    const refused = new Set(planned.flagged.map((row) => String(row.address)))
    throw doNotContact(recipients.filter((address) => refused.has(address)))
  }
  const a = planned.anchor
  // Pin every selected fact, including the independently mutable source and identity rows. The same selector in the guard also pins latest eligibility.
  // The recipients are not a pinned fact: the guard asks again at commit, so a flag set or an identity moved in between aborts the unit. The counterpart is: the identity, its contact and its version, and that it is still the only one.
  const guards = (qc: QueryContext) => [
    planned.google
      ? sql<SqlBool>`exists(select 1 from (${connection}) c where c.identity_id=${c.identity_id} and c.owner_id=${c.owner_id} and c.account_id=${c.account_id} and c.updated_at=${c.updated_at} and c.granted_scopes=${c.granted_scopes} and c.mailbox=${c.mailbox})`
      : sql<SqlBool>`exists(select 1 from (${connection}) c where c.identity_id=${c.identity_id} and c.owner_id=${c.owner_id} and c.account_id=${c.account_id} and c.updated_at=${c.updated_at} and c.granted_scopes=${c.granted_scopes} and c.mailbox=${c.mailbox} and c.address_kind=${c.address_kind} and c.connector=${c.connector} and c.capabilities=${c.capabilities})`,
    ...(a && anchor
      ? [
          sql<SqlBool>`exists(select 1 from (${anchor}) a where a.message_id=${a.message_id} and a.external_id=${a.external_id} and a.source_id=${a.source_id} and a.provider_message_id=${a.provider_message_id} and a.provider_thread_id=${a.provider_thread_id} and a.occurred_at=${a.occurred_at})`,
        ]
      : []),
    ...(other && counterpart
      ? [
          sql<SqlBool>`(select count(*) from (${counterpart}))=1`,
          sql<SqlBool>`exists(select 1 from (${counterpart}) x where x.identity_id=${other.identity_id} and x.value=${other.value} and x.contact_id is ${other.contact_id} and x.updated_at=${other.updated_at})`,
          ...(checked ? [sql<SqlBool>`not exists(select 1 from (${counterpart}) x where x.flagged=1)`] : []),
        ]
      : checked
        ? [sql<SqlBool>`not exists ${flaggedRecipientsQuery(qc, recipients)}`]
        : []),
  ]
  const phone = String(c.address_kind ?? 'email') === 'phone'
  return {
    // A number has no domain: the default (`vibase.invalid`).
    ...(phone ? {} : { clientRefDomain: String(c.mailbox).split('@')[1] }),
    resolution: {
      connection_id: id,
      owner_id: c.owner_id,
      mailbox: c.mailbox,
      connector: planned.google ? null : c.connector,
      // The channel and the counterpart as authorised (invariant 9): the transport reads them, never the thread.
      channel,
      ...(other ? { counterpart: String(other.value) } : {}),
      ...(a ? { anchor: a } : {}),
    },
    guards,
  }
}

export function messageSendOperation(connectors: readonly InstalledConnector[] = []) {
  const op = enqueuedOperation({
    name: 'messages.send',
    summary: 'Send plain-text email, or reply on a direct-message thread',
    description:
      "Sends from a connected Gmail mailbox or from a connector's connection that can send (an installed connector's, as schema.get lists it). Email: mode new with a subject and one to fifty recipients, or mode reply with a thread_id and one to fifty recipients. A direct-message thread (WhatsApp): mode reply with a thread_id and no recipients (422 recipients_not_allowed if you pass any); the message goes to the thread's one other participant (409 no_counterpart when there is not exactly one), from the connection's own number. Mode new on a direct-message connection is 422 template_required. A recipient in to is an email address, or a phone number in E.164 form (+ then 7 to 15 digits) for a direct-message channel; a phone in to on an email send is 400 validation_error ('Invalid email address'), and cc and bcc take email only. A send is category outreach unless you pass category: service, and outreach to a recipient whose contact has do_not_contact is 409 recipient_do_not_contact.",
    path: '/messages/send',
    scope: { resource: 'messages', action: 'write' },
    readScope: { resource: 'messages', action: 'read' },
    transport: 'gmail',
    transportFor: (resolution) => (typeof resolution.connector === 'string' ? 'connector' : 'gmail'),
    input: sendInput,
    authorise: (env, args, ctx) => authorise(connectors, env, args, ctx),
  })
  op.proposal = {
    eligible: true,
    alsoRequires:
      'Reply requires messages:read. New mail needs no read scope. Connection credentials remain human-managed.',
  }
  return op
}
