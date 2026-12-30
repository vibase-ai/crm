---
'@vibase/connector': minor
---

`host.setStatus`'s reason is now a code: a lower-case letter, then lower-case letters, digits and underscores, at most 64 (`STATUS_REASON_PATTERN`). Anything else, an empty string included, is refused with the new `invalid_reason` error code, by the fake host as by core's. Core stores the reason with the status change and shows it as the connection's `last_error_code`; it is cleared when the status becomes `active` or the person reconnects. The kit's README and `setStatus` doc comment no longer say the reason is only logged.
