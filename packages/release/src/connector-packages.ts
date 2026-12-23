// The installable connector packages of the release ([[CHN1071]] D4, D6; [[API1099]] D34, 1099.2): a connector an operator installs beside the kit and re-exports in `connectors/<name>.ts`. Each is built, staged, laid out, scanned, packed, checked,
// versioned and released the same way, so the release's modules take this list rather than naming the sandbox: Tally is the second entry, the Zernio DM connector the third ([[CHN213]]), the Outlook connector the fourth ([[CHN1133]]), and Typeform ([[API1088]]) would be the next.

export interface InstallableConnector {
  /** The short name: the tarball is `vibase-connector-<key>-<version>.tgz` and the connector file is `connectors/<key>.ts`. */
  key: 'sandbox' | 'tally' | 'zernio-dms' | 'outlook'
  /** The workspace folder under `packages/`. */
  dir: 'connector-sandbox' | 'connector-tally' | 'connector-zernio-dms' | 'connector-outlook'
  /** The npm name. */
  name:
    | '@vibase/connector-sandbox'
    | '@vibase/connector-tally'
    | '@vibase/connector-zernio-dms'
    | '@vibase/connector-outlook'
  /** What the layout's messages call it. */
  noun: string
  /** The published package's description. */
  description: string
}

export const SANDBOX: InstallableConnector = {
  key: 'sandbox',
  dir: 'connector-sandbox',
  name: '@vibase/connector-sandbox',
  noun: 'the sandbox',
  description:
    'The Vibase sandbox: an email connector with no provider behind it, to try capture, sending and the agent loop on your own instance.',
}

export const TALLY: InstallableConnector = {
  key: 'tally',
  dir: 'connector-tally',
  name: '@vibase/connector-tally',
  noun: 'the Tally connector',
  description:
    "The Vibase Tally connector: verifies Tally's signed webhook deliveries and turns a form response into a form submission on your own instance.",
}

export const ZERNIO_DMS: InstallableConnector = {
  key: 'zernio-dms',
  dir: 'connector-zernio-dms',
  name: '@vibase/connector-zernio-dms',
  noun: 'the Zernio DM connector',
  description:
    "The Vibase Zernio direct-message connector: captures a WhatsApp Business number's messages from Zernio's webhooks and replies through Zernio, on your own instance.",
}

export const OUTLOOK: InstallableConnector = {
  key: 'outlook',
  dir: 'connector-outlook',
  name: '@vibase/connector-outlook',
  noun: 'the Outlook connector',
  description:
    'The Vibase Outlook connector: connects a Microsoft 365 or Outlook.com mailbox through the browser, captures its Inbox and Sent Items through Microsoft Graph and sends and replies from it, on your own instance.',
}

/** In publish order after the kit; the release's lists (the tarballs, the version group, the publish lines) follow it. */
export const INSTALLABLE_CONNECTORS: readonly InstallableConnector[] = [SANDBOX, TALLY, ZERNIO_DMS, OUTLOOK]

export const tarballName = (c: InstallableConnector, version: string): string =>
  `vibase-connector-${c.key}-${version}.tgz`
