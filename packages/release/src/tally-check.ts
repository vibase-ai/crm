// The Tally steps of `release:check` ([[API1099]] D34): the generic check of an installable connector package over `@vibase/connector-tally`, with a consumer that signs a delivery the way Tally does and runs the installed preset.
import { checkInstallableConnectorTarball } from './connector-packages-check.js'
import { TALLY } from './connector-packages.js'

/** Run from the install directory: the installed package's preset verifies a delivery signed with node:crypto over its exact bytes, refuses another signature, and normalizes the delivery. */
const RUNTIME_CONSUMER = `import { createHmac } from 'node:crypto'
import tally from '@vibase/connector-tally'
const preset = tally.inbound.tally
const body = JSON.stringify({ eventId: 'e1', eventType: 'FORM_RESPONSE', data: { formName: 'Contact', fields: [{ key: 'k1', label: 'Email', type: 'INPUT_EMAIL', value: 'ann@example.test' }] } }, null, 2)
const verifyWith = (signature) => preset.verify({ body: new TextEncoder().encode(body), headers: new Headers({ 'tally-signature': signature }), secrets: ['a-secret'] })
const normalized = await preset.normalize({ content_type: 'application/json', headers: {}, body })
console.log(JSON.stringify({
  kind: tally.kind,
  id: tally.id,
  provider: tally.provider.id,
  presets: Object.keys(tally.inbound).join(),
  connectable: typeof tally.connect === 'function' || tally.channels !== undefined || tally.capabilities !== undefined,
  eventId: JSON.stringify(preset.event_id),
  unsigned: preset.unsigned === true,
  signed: await verifyWith(createHmac('sha256', 'a-secret').update(body).digest('base64')),
  forged: await verifyWith(createHmac('sha256', 'another').update(body).digest('base64')),
  form: normalized.form,
  submitter: normalized.submitter && normalized.submitter.email,
}))
`

export function checkTallyTarball(o: {
  tarball: string
  connectorTarball: string
  root: string
  version: string
  kitVersion: string
  databaseIds: string[]
  log: (line: string) => void
}): void {
  checkInstallableConnectorTarball(TALLY, {
    ...o,
    consumer: {
      script: RUNTIME_CONSUMER,
      judge: (ran) =>
        ran.kind !== 'vibase.connector' ||
        ran.id !== 'tally' ||
        ran.provider !== 'tally' ||
        ran.presets !== 'tally' ||
        ran.connectable !== false ||
        ran.eventId !== '{"field":"eventId"}' ||
        ran.unsigned !== true ||
        ran.signed !== true ||
        ran.forged !== false ||
        ran.form !== 'Contact' ||
        ran.submitter !== 'ann@example.test'
          ? JSON.stringify(ran)
          : null,
      passed:
        'tally runtime: id tally, one preset tally, no connect; a delivery signed over its exact bytes verifies and a forged one does not; the form response normalizes to a form and its submitter',
    },
  })
}
