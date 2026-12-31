# RESULT: #1175 existing Outlook connection gets sync state without reconnect

Branch `fix/1175-outlook-sync-existing`, one commit (test only).

## Finding
Triggers of an Outlook sync after connect: `connected` (once), Graph change notifications and `missed` lifecycle events (`handle`), and the connector tick every 15 minutes (`tick.ts`, `dispatch`), which starts a `sync` per active connection holding `capture` (invariant 11 kept: it only dispatches). Core's per-minute tick runs connector ticks (`compose.ts` `connectorTicks`). A sync that reaches every folder's delta link records ok (`sync.ts` `record`).
So an already-connected account is served by the tick within 15 minutes. No code path was missing. The latest tag is v0.10.0 (2026-12-21); #1158's changesets are unreleased, so hq most likely runs a build without the record step. Not verifiable from here (no hq access).

## Tests
- `packages/connector-outlook/src/lifecycle.test.ts`, new `#1175` group: account with delta links held from old code, tick dispatches one sync, running that instance records `{ ok: true }` for c1.
- Absence mutation: removing the `record(... { ok: true })` call fails this test; restored, 9/9 pass.
- `pnpm -C packages/connector-outlook typecheck` green; biome clean.

## Decisions (decisions log, issue 1175)
1. No code defect; proof test only; likeliest cause is #1158 not yet released/deployed to hq.
2. `connections.sync` stays refused for connector connections (CHN1069 D11, CHN1150); no changeset, Zernio untouched.

## Unverified
Against real Microsoft/hq: that hq runs a build without #1158, and that its connection holds `capture` and is `active`. After upgrading hq, `last_synced_at` should appear within about 15 minutes; if not, check its Workflow runs for `sync` outcomes `held`, `stopped` or `chained`, which record nothing by design (1158.5).
