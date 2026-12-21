// A Tally form is submitted: record it as a form submission in Vibase, and put the company the lead named on their contact.
// `inbound('tally-demo', { integration: 'tally' })` makes the deploy create the endpoint (or make it match); you paste the URL it prints into the form's webhook settings in Tally.
// This file is tested with a fake step and a fake Vibase (tally-intake.test.ts).
import { Automation, type AutomationEvent, defineAutomation, inbound, type WorkflowStep } from '@vibase/automation'

const automation = defineAutomation({
  on: [inbound('tally-demo', { integration: 'tally' })],
  // `events:read` lets Vibase deliver to this agent, and `inbound_webhooks:read` is the read scope of the delivery. The rest is what `run` calls: capture the receipt (`inbound_webhooks:write`),
  // read the answers it became (`messages:read`), find the submitter's contact (`interactions:read`, `contacts:read`) and fill its fields (`contacts:write`).
  scopes: [
    'events:read',
    'inbound_webhooks:read',
    'inbound_webhooks:write',
    'messages:read',
    'interactions:read',
    'contacts:read',
    'contacts:write',
  ],
})
export default automation

/** Every step talks to Vibase, so each retries on a transport or 5xx error. */
const VIBASE_STEP = {
  retries: { limit: 4, delay: '10 seconds', backoff: 'exponential' },
  timeout: '1 minute',
} as const

/** Tally's question labels (what the person saw) to your contact's custom fields: declare `company_name__c` and `company_size__c` under `extend.contacts.fields` in vibase.schema.json. */
const FIELDS: Record<string, string> = { Company: 'company_name__c', 'Company size': 'company_size__c' }

/** Markdown renders a backslash before ASCII punctuation (`Acme\\@x`): the content is read back without them. */
const unescape = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1')

/** The answers a form submission's content holds, one `**Question:** answer` paragraph each. */
function answersOf(content: string): Record<string, string> {
  const answers: Record<string, string> = {}
  for (const match of content.matchAll(/^\*\*(.+?):\*\* (.*)$/gm)) answers[unescape(match[1]!)] = unescape(match[2]!)
  return answers
}

export class TallyIntake extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const vibase = automation.client(this.env)
    // Anyone who knows an unsigned endpoint's URL can post to it, and the body is theirs: only a receipt whose signature was checked is acted on.
    if (!event.payload.after.verified) return { outcome: 'skipped', reason: 'unverified' }

    // Only the receipt's id: the tally integration's connector turns the body into the form, the submitter and the answers. The same receipt captured again answers `existing: true` and writes nothing.
    const captured = await step.do('capture the submission', VIBASE_STEP, () =>
      vibase.inboundWebhooks.capture({ id: event.payload.resource_id }),
    )
    if (captured.existing) return { outcome: 'already_captured' }

    return step.do('fill the contact', VIBASE_STEP, async () => {
      const interaction = await vibase.interactions.get({ id: captured.interaction_id })
      const from = interaction.participants.find((p) => p.role === 'from')
      const identity = from ? await vibase.identities.get({ id: from.identity_id }) : null
      if (!identity?.contact_id) return { outcome: 'captured', contact: null }

      const answers = answersOf((await vibase.messages.content({ id: captured.message_id })).content)
      const fields = Object.fromEntries(
        Object.entries(FIELDS).flatMap(([label, field]) =>
          answers[label] === undefined ? [] : [[field, answers[label]]],
        ),
      )
      // The built-in operation table does not know your `__c` fields: `vibase gen types` writes one that does (`workspaceOperations`, passed as `operations` to `defineAutomation`), which makes this cast unnecessary.
      if (Object.keys(fields).length > 0) await vibase.contacts.update({ id: identity.contact_id, ...fields } as never)
      return { outcome: 'captured', contact: identity.contact_id }
    })
  }
}
