-- [[API1087]] D31 (API1092): a form may have no browser intake. `forms` gains `intake` ('browser' | 'none'); `public_id` becomes nullable (still unique, still shape-checked when set); and
-- `forms_identity_field` is replaced by CHECKs that say what each kind holds: a browser form has a public id and an identity field, a `none` (captured) form has no public id, no mapping, no consent
-- text and no challenge. Every existing row is a browser form. Captured forms are found by name through `idx_forms_live_name` (live names unique, NOCASE, across both kinds): no new index.
--
-- `forms` is a parent (`form_allowed_origins`, `message_sources` and `thread_sources` reference it), so it is rebuilt through a side table, not `forms_new` + RENAME (`db-schema-and-migrations`):
-- the rows are copied aside, the table dropped and created again, the rows copied back (these inserts clear the deferred foreign-key counter the DROP raised), the side table dropped, the index re-created.
-- The first statement refuses the whole migration when a row would fail a new CHECK (none can: every existing row gets intake 'browser', which needs what the old CHECK already held).

PRAGMA defer_foreign_keys = on;

INSERT INTO unit_assertion (ok) SELECT 0 WHERE EXISTS (
  SELECT 1 FROM forms WHERE public_id IS NULL OR (email_field IS NULL AND phone_field IS NULL)
);

CREATE TABLE forms_backup AS SELECT * FROM forms;

DROP TABLE forms;

CREATE TABLE forms (
  id TEXT PRIMARY KEY NOT NULL REFERENCES agents (id),
  name TEXT NOT NULL CONSTRAINT forms_name_length CHECK (length(name) BETWEEN 1 AND 200),
  intake TEXT NOT NULL DEFAULT 'browser' CONSTRAINT forms_intake CHECK (intake IN ('browser', 'none')),
  public_id TEXT UNIQUE CONSTRAINT forms_public_id_shape CHECK (length(public_id) = 30 AND substr(public_id, 1, 4) = 'frm_' AND substr(public_id, 5) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'),
  enabled INTEGER NOT NULL DEFAULT 1 CONSTRAINT forms_enabled CHECK (enabled IN (0, 1)),
  email_field TEXT CONSTRAINT forms_email_field_shape CHECK (email_field IS NULL OR (length(email_field) BETWEEN 1 AND 64 AND email_field NOT GLOB '*[^]A-Za-z0-9_.[-]*')),
  phone_field TEXT CONSTRAINT forms_phone_field_shape CHECK (phone_field IS NULL OR (length(phone_field) BETWEEN 1 AND 64 AND phone_field NOT GLOB '*[^]A-Za-z0-9_.[-]*')),
  name_field TEXT CONSTRAINT forms_name_field_shape CHECK (name_field IS NULL OR (length(name_field) BETWEEN 1 AND 64 AND name_field NOT GLOB '*[^]A-Za-z0-9_.[-]*')),
  consent_text TEXT CONSTRAINT forms_consent_text_length CHECK (consent_text IS NULL OR (length(consent_text) BETWEEN 1 AND 2000)),
  challenge TEXT NOT NULL DEFAULT 'turnstile' CONSTRAINT forms_challenge CHECK (challenge IN ('none', 'turnstile')),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT forms_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  updated_at TEXT NOT NULL CONSTRAINT forms_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  deleted_at TEXT CONSTRAINT forms_deleted_at_timestamp CHECK (deleted_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at) = deleted_at, 0))),
  CONSTRAINT forms_browser_form CHECK (intake <> 'browser' OR (public_id IS NOT NULL AND (email_field IS NOT NULL OR phone_field IS NOT NULL))),
  CONSTRAINT forms_captured_form CHECK (intake <> 'none' OR (public_id IS NULL AND email_field IS NULL AND phone_field IS NULL AND name_field IS NULL AND consent_text IS NULL AND challenge = 'none')),
  CONSTRAINT forms_fields_distinct CHECK (
    (email_field IS NULL OR phone_field IS NULL OR email_field <> phone_field)
    AND (email_field IS NULL OR name_field IS NULL OR email_field <> name_field)
    AND (phone_field IS NULL OR name_field IS NULL OR phone_field <> name_field)
  )
) STRICT;

INSERT INTO forms (id, name, intake, public_id, enabled, email_field, phone_field, name_field, consent_text, challenge, created_by, created_at, updated_at, deleted_at)
SELECT id, name, 'browser', public_id, enabled, email_field, phone_field, name_field, consent_text, challenge, created_by, created_at, updated_at, deleted_at FROM forms_backup;

DROP TABLE forms_backup;

CREATE UNIQUE INDEX idx_forms_live_name ON forms (name COLLATE NOCASE) WHERE deleted_at IS NULL;
