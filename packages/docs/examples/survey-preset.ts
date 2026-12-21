// A connector that only contributes an inbound preset: a survey tool that signs its webhooks with HMAC-SHA1, which no built-in scheme covers, and posts each response as JSON. One file, `connectors/survey.ts` in an instance
// folder. The guide "Build a custom connector" walks through it.
import {
  defineConnector,
  defineProvider,
  hmac,
  timingSafeEqual,
  type FormAnswer,
  type InboundBody,
  type InboundVerifyCallback,
  type NormalizedSubmission,
} from '@vibase/connector'

const provider = defineProvider({ id: 'survey' })

/** `X-Survey-Signature` is the base64 HMAC-SHA1 of the raw body. Every secret is compared (the current one, then the previous one for 24 hours after a change), in constant time. */
const verify: InboundVerifyCallback = async ({ body, headers, secrets }) => {
  const given = headers.get('x-survey-signature')
  if (given === null || given === '') return false
  let ok = false
  for (const secret of secrets) {
    if (!secret) continue
    if (timingSafeEqual(await hmac('SHA-1', secret, body, 'base64'), given)) ok = true
  }
  return ok
}

interface SurveyResponse {
  type?: unknown
  survey?: { title?: unknown }
  respondent?: { email?: unknown; name?: unknown }
  answers?: Array<{ question?: unknown; answer?: unknown }>
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

/** A stored delivery as a form submission: the survey's title, the respondent, and one answer per question. A throw is `422 normalize_failed` on the capture call. */
function normalize(delivery: InboundBody): NormalizedSubmission {
  const event = (delivery.json ?? JSON.parse(delivery.body)) as SurveyResponse
  if (event.type !== 'response.completed') throw new Error('only a completed response is a submission')
  const answers: FormAnswer[] = (event.answers ?? []).flatMap((a) => {
    const name = text(a.question)
    if (name === undefined) return []
    if (Array.isArray(a.answer)) return [{ name, value: a.answer.map(String) }]
    const value = text(a.answer)
    return value === undefined ? [] : [{ name, value }]
  })
  const email = text(event.respondent?.email)
  const name = text(event.respondent?.name)
  const form = text(event.survey?.title)
  return {
    ...(form !== undefined ? { form } : {}),
    ...(email !== undefined ? { submitter: { email, ...(name !== undefined ? { name } : {}) } } : {}),
    answers,
  }
}

export default defineConnector({
  id: 'survey',
  provider,
  // No channels, capabilities or connect: this connector has no connection. It names one integration, `survey`.
  inbound: {
    survey: { verify, event_id: { field: 'response_id' }, normalize },
  },
})
