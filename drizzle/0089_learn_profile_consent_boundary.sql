-- Leave earlier grants and guidance in place for audit. The activation-bound
-- format cannot use them, and legacy clients cannot use pre-0089 tokens.
ALTER TABLE notebook_learn_epochs ADD COLUMN form_nonce TEXT;
UPDATE notebook_learn_epochs SET form_nonce=lower(hex(randomblob(16)));

CREATE TABLE notebook_learn_activations (
  sequence INTEGER PRIMARY KEY CHECK(sequence>0),
  deployment_id TEXT NOT NULL CHECK(deployment_id IN ('learning-hub-local','learning-hub-staging','learning-hub-production')),
  activation_id TEXT NOT NULL UNIQUE CHECK(length(activation_id)=32 AND activation_id NOT GLOB '*[^0-9a-f]*'),
  previous_id TEXT,
  app_commit TEXT,
  learner_id TEXT,
  subject_id TEXT,
  epoch TEXT,
  CHECK((app_commit IS NULL AND learner_id IS NULL AND subject_id IS NULL AND epoch IS NULL)
    OR (app_commit IS NOT NULL AND length(app_commit)=40 AND app_commit NOT GLOB '*[^0-9a-f]*'
      AND learner_id IS NOT NULL AND subject_id IS NOT NULL AND epoch IS NOT NULL))
);
CREATE INDEX notebook_learn_activation_latest ON notebook_learn_activations(deployment_id,sequence DESC);

CREATE TRIGGER notebook_learn_activation_no_reuse BEFORE INSERT ON notebook_learn_activations
WHEN EXISTS(SELECT 1 FROM notebook_learn_activations WHERE activation_id=NEW.activation_id OR sequence=NEW.sequence)
BEGIN
  SELECT RAISE(ABORT,'Learn Profile activation ID already used');
END;

CREATE TRIGGER notebook_learn_activation_append AFTER INSERT ON notebook_learn_activations
WHEN NEW.sequence < (SELECT max(sequence) FROM notebook_learn_activations)
  OR NEW.previous_id IS NOT (SELECT activation_id FROM notebook_learn_activations
    WHERE deployment_id=NEW.deployment_id AND sequence<NEW.sequence ORDER BY sequence DESC LIMIT 1)
  OR (NEW.app_commit IS NOT NULL AND (NEW.previous_id IS NULL OR EXISTS(
    SELECT 1 FROM notebook_learn_activations WHERE activation_id=NEW.previous_id AND app_commit IS NOT NULL)))
BEGIN
  SELECT RAISE(ABORT,'Learn Profile activation requires the current inactive deployment head');
END;

CREATE TRIGGER notebook_learn_activation_no_update BEFORE UPDATE ON notebook_learn_activations
BEGIN
  SELECT RAISE(ABORT,'Learn Profile activation is append only');
END;
CREATE TRIGGER notebook_learn_activation_no_delete BEFORE DELETE ON notebook_learn_activations
BEGIN
  SELECT RAISE(ABORT,'Learn Profile activation is append only');
END;

-- This request-time admission is intentionally absent from the backup format.
ALTER TABLE learner_requests ADD COLUMN learn_profile_receipt TEXT;
