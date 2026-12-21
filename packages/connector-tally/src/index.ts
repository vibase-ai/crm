// @vibase/connector-tally (API1099 D34): Tally's signed webhook deliveries, verified, and a form response turned into a form submission. It has no connection, no channel and no capture of its own: it contributes one inbound preset, `tally`,
// to the endpoints an operator creates (`inbound_endpoints.create` with `integration: 'tally'`).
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

const provider = defineProvider({ id: 'tally' })

/**
 * `Tally-Signature` is the base64 of HMAC-SHA256 over the raw body, no prefix (tally.so/help/webhooks). The bytes are the ones Tally sent: re-serialising the parsed JSON is the classic mistake. Compared in constant time against each secret
 * given (the current one, then the previous one while it still verifies); a missing header, a hex or `sha256=` prefixed value, or no secret is false.
 */
const verify: InboundVerifyCallback = async ({ body, headers, secrets }) => {
  const given = headers.get('tally-signature')
  if (given === null || given === '') return false
  let ok = false
  for (const secret of secrets) {
    if (secret === undefined || secret === '') continue
    // Every secret is compared, so the time does not say which one matched.
    if (timingSafeEqual(await hmac('SHA-256', secret, body, 'base64'), given)) ok = true
  }
  return ok
}

interface TallyOption {
  id?: unknown
  text?: unknown
}
interface TallyField {
  key?: unknown
  label?: unknown
  type?: unknown
  value?: unknown
  options?: unknown
  rows?: unknown
  columns?: unknown
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const textOf = (v: unknown): string =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v)
const optionTexts = (options: unknown): Map<string, string> =>
  new Map(
    (Array.isArray(options) ? (options as TallyOption[]) : []).flatMap((o) =>
      isRecord(o) && typeof o.id === 'string' && typeof o.text === 'string' ? [[o.id, o.text] as const] : [],
    ),
  )
const inTexts = (ids: unknown, options: unknown): string[] => {
  const names = optionTexts(options)
  return (Array.isArray(ids) ? ids : [ids])
    .filter((id) => id !== null && id !== undefined && id !== '')
    .map((id) => names.get(String(id)) ?? textOf(id))
}

/** The answer a field makes, or `undefined` when it is empty or a checkbox group's per-option boolean. */
function answerOf(f: TallyField): FormAnswer | undefined {
  const name = typeof f.label === 'string' && f.label !== '' ? f.label : typeof f.key === 'string' ? f.key : ''
  if (name === '') return undefined
  const { value } = f
  if (value === null || value === undefined || value === '') return undefined
  switch (f.type) {
    case 'CHECKBOXES':
      // The group field holds the checked option ids; Tally sends one more field per option with a boolean, which the group already says.
      if (typeof value === 'boolean') return undefined
      return list(name, inTexts(value, f.options))
    case 'MULTIPLE_CHOICE':
    case 'DROPDOWN': {
      const texts = inTexts(value, f.options)
      return texts.length === 0 ? undefined : { name, value: texts.join(', ') }
    }
    case 'MULTI_SELECT':
    case 'RANKING':
      return list(name, inTexts(value, f.options))
    case 'FILE_UPLOAD':
    case 'SIGNATURE':
      return list(
        name,
        (Array.isArray(value) ? value : [value]).flatMap((file) =>
          isRecord(file) && typeof file.url === 'string' && file.url !== '' ? [file.url] : [],
        ),
      )
    case 'MATRIX': {
      if (!isRecord(value)) return undefined
      const rows = optionTexts(f.rows)
      const columns = optionTexts(f.columns)
      return list(
        name,
        Object.entries(value).flatMap(([row, picked]) => {
          const cells = (Array.isArray(picked) ? picked : [picked]).map((c) => columns.get(String(c)) ?? textOf(c))
          return cells.length === 0 ? [] : [`${rows.get(row) ?? row}: ${cells.join(', ')}`]
        }),
      )
    }
    default:
      if (Array.isArray(value)) return list(name, value.map(textOf))
      return { name, value: textOf(value) }
  }
}
const list = (name: string, values: string[]): FormAnswer | undefined =>
  values.length === 0 ? undefined : { name, value: values }

// Core's capture limits (`inbound_webhooks.capture`, API1097 D27): a form name of 200 characters, an answer name of 256, a value of 10,000, a list of 50 entries, 200 answers. Past any, core refuses the capture; the connector shortens instead, so a long
// answer costs its tail and never the whole submission.
const FORM_NAME_MAX = 200
const ANSWER_NAME_MAX = 256
const ANSWER_VALUE_MAX = 10_000
const ANSWER_LIST_MAX = 50
const ANSWERS_MAX = 200
const clamp = (a: FormAnswer): FormAnswer => ({
  name: a.name.slice(0, ANSWER_NAME_MAX),
  value:
    typeof a.value === 'string'
      ? a.value.slice(0, ANSWER_VALUE_MAX)
      : a.value.slice(0, ANSWER_LIST_MAX).map((v) => v.slice(0, ANSWER_VALUE_MAX)),
})

/** D34: only a `FORM_RESPONSE` event is a submission; anything else throws, so capture answers `422`. */
function normalize(delivery: InboundBody): NormalizedSubmission {
  const event: unknown = delivery.json ?? JSON.parse(delivery.body)
  if (!isRecord(event) || event.eventType !== 'FORM_RESPONSE')
    throw new Error('not a Tally FORM_RESPONSE event: only a form response is a submission')
  const data = event.data
  if (!isRecord(data) || !Array.isArray(data.fields)) throw new Error('the Tally event has no data.fields')
  const fields = data.fields.filter(isRecord) as TallyField[]
  const answers = fields
    .flatMap((f) => answerOf(f) ?? [])
    .map(clamp)
    .slice(0, ANSWERS_MAX)
  const firstValueOf = (type: string): string | undefined => {
    const found = fields.find((f) => f.type === type && typeof f.value === 'string' && f.value.trim() !== '')
    return found === undefined ? undefined : (found.value as string)
  }
  const email = firstValueOf('INPUT_EMAIL')
  const phone = firstValueOf('INPUT_PHONE_NUMBER')
  return {
    ...(typeof data.formName === 'string' && data.formName.trim() !== ''
      ? { form: data.formName.trim().slice(0, FORM_NAME_MAX).trim() }
      : {}),
    ...(email !== undefined ? { submitter: { email } } : phone !== undefined ? { submitter: { phone } } : {}),
    answers,
  }
}

export default defineConnector({
  id: 'tally',
  provider,
  inbound: {
    tally: { verify, event_id: { field: 'eventId' }, unsigned: true, normalize },
  },
})
