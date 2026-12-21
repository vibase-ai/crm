# @vibase/connector-tally

## 0.10.0

### Minor Changes

- dcdc12e: Tally, `@vibase/connector-tally`: a connector that only contributes an inbound preset, versioned and released on its own, only when it changes (its first version is 0.10.0), with the kit as a peer dependency (`>=` the kit it was built with, `<1`); install it with `npm install @vibase/connector-tally @vibase/connector@<your server version>`. Install it with one line in `connectors/tally.ts`, then create an endpoint from the preset (`inbound_endpoints.create` with `integration: 'tally'`) and paste its URL into the form's webhook in Tally. A delivery is verified by `Tally-Signature` (the base64 HMAC-SHA256 of the raw body, or unsigned with `signed: false`), repeated deliveries are answered as duplicates by `eventId`, and `inbound_webhooks.capture` turns a form response into a form submission by the form's name, with the submitter's email or phone and the answers by label.
  
  The deploy now accepts a connector with `inbound` and no `connect`, `channels` or `capabilities`, and refuses one with neither `connect` nor any inbound integration, an inbound key that is not an integration name, and two connectors offering one integration name (each naming its files). `release:check` installs and runs the Tally package and composes the Worker with it; a release carries the Tally tarball, `vibase-connector-tally-<version>.tgz`, only when Tally's version changed.
