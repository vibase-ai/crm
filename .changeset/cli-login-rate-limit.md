---
'@vibase/cli': patch
---

`vibase login` keeps waiting when the authorization server answers a poll with HTTP 429: it waits the `Retry-After` or `X-Retry-After` seconds, or polls 5 seconds slower when neither is given. If the sign-in code would expire first, it stops with `rate_limited` and says so.
