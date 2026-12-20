-- [[API1087]] D19, D30: `form_submission` is an interaction kind, and the captured interactions of built-in form submissions become that kind. A
-- submission through `/f` is a message of kind `message` on the `form` channel; its interaction carries `form_submission` from now on ([[API1087]] D21), and the
-- earlier ones are converted here. A form-channel `reaction`, an email interaction and every logged interaction keep their kind. No event is written: the past
-- `interaction.created` images keep `kind: 'message'`, they are history. The `interactions_logged_points_nowhere` CHECK is not widened, so the operation (not
-- the database) refuses to log a `form_submission` ([[API1087]] D29).

INSERT INTO interaction_kinds (kind) VALUES
  ('form_submission');

-- The trigger refuses every UPDATE of a captured row, the conversion below included. It is created again, as 0002 defines it, after the conversion.
DROP TRIGGER interactions_append_only;

UPDATE interactions SET kind = 'form_submission' WHERE origin = 'captured' AND channel = 'form' AND kind = 'message';

CREATE TRIGGER interactions_append_only BEFORE UPDATE ON interactions
WHEN old.origin = 'captured' OR new.origin <> old.origin
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
