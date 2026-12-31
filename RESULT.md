# #1176 Reconnect keeps the corrected address (regression of #1163)

## Outcome
Not reproduced. No product code changed. The real reconnect path updates the live connection in place and keeps the corrected address.

## What was checked
- Reconnect matches the live row on (provider, account_id) (`liveConnectionOperation`, `connectorUnit` EXISTING read), not on address or identity. For Outlook, account_id is Microsoft's stable /me id, unchanged since #1131.
- D32 (`connector-oauth.ts`) replaces complete's address with the live row's identity value before the guard, the unit and the hook; the unit's reconnect UPDATE does not touch identity_id.
- Added a test in `packages/api/src/connections/connector-oauth.integration.d1.test.ts` ("#1176"): connected, a Google connection holds the alias identity, owner corrected the address, connection errored (reauth_required), reconnect with complete answering the alias. Result: same connection id returned, row count unchanged, status active, identity still the corrected address. Green on main code.
- Gmail reconnect updates in place by google_sub (`connect-mailbox.ts`); connections.create connectors (Zernio) answer 409 already_connected for a connected account. Neither creates a second row for one account.
- Threads and messages hang off connection_id: an in-place reconnect keeps them; nothing is moved or duplicated.

## Decisions
- 1176.1: no defect found; the test stays as a guard, no code change.
- 1176.2: the only way to get a new id with the provider's address is a callback that found no live row (the old one disconnected or purged first, or hq on a build before f49f41a0).

## Follow-up (owner: connected again while active, no reconnect action)
The active-connection path was already covered (trip: authorize, then callback). No branch deletes or replaces an active row: the only soft-delete writer is connections.delete. Added an info log in the callback (reconnects <id> or finds no live connection of this account) so the next hq connect shows which branch ran. Likely explanations remain a different Microsoft account id on the second consent, or hq on an older build.

## Unverified
Whether 01a2cb95 was disconnected/purged before the reconnect, and what build hq runs. Check hq's `connection.deleted` event and `connection_purges` for 01a2cb95, and the deployed version. Not read: hq is off limits to agents.
