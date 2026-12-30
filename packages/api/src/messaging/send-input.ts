import { z } from 'zod'
import { PHONE_E164, stripPhoneSeparators } from '../identity/normalize.js'
import { MESSAGE_CATEGORIES } from '../vocabularies.js'

const bytes = (s: string) => new TextEncoder().encode(s).byteLength
const address = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .max(254)
  .refine((s) => /^[\x21-\x7e]+$/.test(s), 'ASCII mailbox required')
/** [[CHN1151]] D1: a `to` entry is a phone only when it starts with `+` and has no `@` (so `+tag@example.com` stays an email). */
export const isPhoneRecipient = (entry: string): boolean => entry.startsWith('+') && !entry.includes('@')
export const PHONE_REFUSAL = 'Invalid phone number (E.164: + then 7 to 15 digits)'
/**
 * [[CHN1151]] D1, D8: one `to` entry, an email or an E.164 phone. A plain string in the published schema (no `format`: it is not email-only), with
 * no length check beside the email rule's (1151.21); the classification and normalisation run after the parse, so the JSON Schema stays one shape for REST, MCP and the SDK.
 */
const toEntry = z
  .string()
  .trim()
  .overwrite((s) => (isPhoneRecipient(s) ? stripPhoneSeparators(s) : s.toLowerCase()))
  .superRefine((s, ctx) => {
    if (isPhoneRecipient(s)) {
      if (!PHONE_E164.test(s)) ctx.addIssue({ code: 'custom', message: PHONE_REFUSAL })
      return
    }
    for (const issue of address.safeParse(s).error?.issues ?? [])
      ctx.addIssue({ code: 'custom', message: issue.message })
  })
export const RECIPIENTS_REQUIRED = 'one to fifty recipients required'
/** One to fifty recipients across `to`, `cc` and `bcc`. */
export const recipientCountOk = (v: {
  to?: readonly unknown[] | undefined
  cc?: readonly unknown[] | undefined
  bcc?: readonly unknown[] | undefined
}): boolean => {
  const n = (v.to?.length ?? 0) + (v.cc?.length ?? 0) + (v.bcc?.length ?? 0)
  return n >= 1 && n <= 50
}
export const sendInput = z
  .strictObject({
    connection_id: z
      .uuid()
      .describe(
        'A connection that can send: a connected Gmail mailbox with read and send grants, or the connection of an installed connector that holds the send capability.',
      ),
    mode: z
      .enum(['new', 'reply'])
      .describe(
        'new requires subject and forbids thread_id; reply requires thread_id and messages:read, forbids subject, and uses the authorised anchor.',
      ),
    thread_id: z.uuid().optional(),
    category: z
      .enum(MESSAGE_CATEGORIES)
      .default('outreach')
      .describe(
        'What the message is. outreach, the default, is refused to a recipient whose contact has do_not_contact; service (a support reply, an account notice, mail the person expects) is not.',
      ),
    subject: z
      .string()
      .min(1)
      .refine((s) => bytes(s) <= 998 && !/[\x00-\x1f\x7f]/.test(s), 'subject must be a safe single header')
      .optional(),
    to: z
      .array(toEntry)
      .max(50)
      .describe(
        'Email addresses, or for a direct-message channel phone numbers in E.164 (+ then 7 to 15 digits); the connection decides which it accepts.',
      )
      .optional(),
    cc: z.array(address).max(50).optional(),
    bcc: z.array(address).max(50).optional(),
    body: z
      .string()
      .refine((s) => bytes(s) <= 65536, 'body exceeds 65536 UTF-8 bytes')
      .describe('Plain text, at most 65536 UTF-8 bytes. Exact bytes are preserved; no attachments.'),
  })
  .superRefine((v, ctx) => {
    if (v.mode === 'reply' ? !v.thread_id || v.subject !== undefined : !v.subject || v.thread_id !== undefined)
      ctx.addIssue({
        code: 'custom',
        message: 'reply requires thread_id and forbids subject; new requires subject and forbids thread_id',
      })
    // [[CHN1124]] D9: `new` is always email, so the schema keeps the rule; a reply's recipients depend on its thread's channel (an email reply needs one to fifty, a direct-message reply none), which only `authorise` can read.
    if (v.mode === 'new' && !recipientCountOk(v)) ctx.addIssue({ code: 'custom', message: RECIPIENTS_REQUIRED })
  })
  .overwrite((v) => {
    const seen = new Set<string>()
    const unique = (a: string[] | undefined) => (a ?? []).filter((s) => (seen.has(s) ? false : (seen.add(s), true)))
    return {
      ...v,
      connection_id: v.connection_id.toLowerCase(),
      ...(v.thread_id ? { thread_id: v.thread_id.toLowerCase() } : {}),
      to: unique(v.to),
      cc: unique(v.cc),
      bcc: unique(v.bcc),
    }
  })
