---
'@vibase/connector': minor
'@vibase/connector-sandbox': minor
'@vibase/server-d1': minor
---

A connector can now carry the `calendar` channel and write meetings through `host.captureEvents(connection_id, events)`, which runs the capture Google Calendar uses (admission settings, people as identities and never contacts, one writer, cancellations from the stored event). A connector can declare `injectCalendarEvent(input, host)`; the deploy refuses it on a connector without `calendar`, and accepts it as what lets `capture` work. The fake host gains `captureEvents`, and the sandbox connector carries `email` and `calendar` and fabricates meetings.
