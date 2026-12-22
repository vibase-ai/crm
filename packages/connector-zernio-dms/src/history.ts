// Invented WhatsApp history for the Workflow suites (CHN1126): conversations with phone-numbered counterparts, and their messages in the 555-01xx style. Not part of the shipped package.
import { ACCOUNT_ID, message, outgoing } from './fixtures.js'

export const phoneOf = (i: number): string => `1415555${String(1000 + i).padStart(4, '0')}`
export const BASE = Date.parse('2026-12-01T00:00:00.000Z')

export const conv = (i: number, updatedAt = new Date(BASE + i * 60_000).toISOString()) => ({
  id: `conv-${i}`,
  platformConversationId: phoneOf(i),
  accountId: ACCOUNT_ID,
  platform: 'whatsapp',
  participantId: phoneOf(i),
  updatedAt,
})

/** The `j`th message of conversation `i`, one minute apart from `at`; every third one is the business's own. */
export const msg = (i: number, j: number, at = BASE + i * 3_600_000) => {
  const sentAt = new Date(at + j * 60_000).toISOString()
  const common = {
    id: `wamid.c${i}m${j}`,
    conversationId: `conv-${i}`,
    sentAt,
    createdAt: sentAt,
    message: `text ${i}/${j}`,
  }
  return j % 3 === 2
    ? outgoing(common)
    : message({ ...common, senderId: phoneOf(i), senderPhoneNumber: `+${phoneOf(i)}`, senderName: `Person ${i}` })
}

export const messagesOf = (i: number, n: number, at?: number) => Array.from({ length: n }, (_, j) => msg(i, j, at))
