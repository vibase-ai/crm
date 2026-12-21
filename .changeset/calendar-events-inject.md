---
'@vibase/server-d1': minor
'@vibase/sdk': minor
'@vibase/cli': minor
---

`calendar_events.inject` (`POST /calendar-events/inject`, scope `calendar_events:write`) creates, moves, cancels and restores a meeting on a connection whose connector declares `injectCalendarEvent` (the sandbox). A new meeting passes the connection's three calendar capture settings; an inject never creates a contact. `schema.get`'s connector entry replaces `injectable: boolean` with `injects: string[]` (`email`, `calendar`), and the calendar settings' descriptions no longer say Google Calendar only.
