// The R2 layout of a receipt ([[API1091]] D11, invariant 6): the body bytes exactly as received and the request headers (`headers.json`, minus `authorization`, `cookie` and `proxy-authorization`) are two objects under one prefix, which the
// row keeps as `storage_key` (never a record field, never in an event). The prefix names the organisation, the endpoint and the receipt, so an endpoint's objects can be listed and no key is guessable from a name. One module owns the layout:
// the ingress (`ingress.ts`, [[API1096]]) writes it, `content` and `delete_body` read and delete it, and capture's erasure (#1092) deletes it.

/** The prefix of one receipt's objects: `orgs/<org>/inbound/<endpoint id>/<receipt id>`. */
export function receiptStorageKey(organizationId: string, endpointId: string, receiptId: string): string {
  return `orgs/${organizationId.toLowerCase()}/inbound/${endpointId.toLowerCase()}/${receiptId.toLowerCase()}`
}

const checkPrefix = (prefix: string): void => {
  if (prefix === '' || prefix.endsWith('/'))
    throw new Error('an object key prefix must be non-empty and have no trailing slash')
}

/** The body object of a receipt. */
export function receiptBodyKey(storageKey: string): string {
  checkPrefix(storageKey)
  return `${storageKey}/body`
}

/** The headers object of a receipt. */
export function receiptHeadersKey(storageKey: string): string {
  checkPrefix(storageKey)
  return `${storageKey}/headers.json`
}

/** Both keys of a receipt, with the prefix. */
export function receiptKeys(organizationId: string, endpointId: string, receiptId: string) {
  const prefix = receiptStorageKey(organizationId, endpointId, receiptId)
  return { prefix, body: receiptBodyKey(prefix), headers: receiptHeadersKey(prefix) }
}
