---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Form submissions are now captured as interactions of a new kind, `form_submission`, in place of `message` (migration `0013` converts the existing ones, history events keep `message`). The kind is capture-only: `interactions.create` refuses it, and `interactions.list` filters on it. An automation filtering `where: { kind: 'message' }` no longer sees form submissions.
