ALTER TABLE subjects ADD COLUMN setup_protocol INTEGER NOT NULL DEFAULT 1 CHECK(setup_protocol IN (1,2));
ALTER TABLE subjects ADD COLUMN opening_title TEXT;
ALTER TABLE subjects ADD COLUMN learning_purpose TEXT CHECK(learning_purpose IN ('knowledge','language'));
ALTER TABLE subjects ADD COLUMN target_language TEXT CHECK(
  (learning_purpose IS 'language' AND target_language IS NOT NULL AND length(target_language) BETWEEN 2 AND 35)
  OR (learning_purpose IS NOT 'language' AND target_language IS NULL)
);

-- Prior Workers activate a setup subject before saving its first lesson.
-- Require both pieces of the new opening contract at the point it becomes visible.
CREATE TRIGGER require_classified_notebook_opening
BEFORE UPDATE OF status ON subjects
WHEN NEW.setup_protocol=2 AND NEW.status='active' AND OLD.status<>'active'
  AND (NEW.learning_purpose IS NULL OR (OLD.learning_purpose IS NULL AND NOT EXISTS(
    SELECT 1 FROM learning_lessons l JOIN ai_jobs j ON j.id=l.origin_job_id
    WHERE l.subject_id=NEW.id AND l.user_id=NEW.learner_id AND l.slot='primary' AND l.kind='diagnostic'
      AND j.subject_id=NEW.id AND j.learner_id=NEW.learner_id AND j.kind='plan' AND j.purpose='initial'
      AND j.status IN ('leased','succeeded')
  )))
BEGIN
  SELECT RAISE(ABORT, 'Classified notebook needs its first lesson');
END;

-- Prior binaries use the old two-call reservation. A classified opening can
-- reserve only once and only after its compatible context was persisted.
CREATE TRIGGER reserve_classified_notebook_call
BEFORE UPDATE OF openai_calls ON ai_jobs
WHEN NEW.openai_calls>OLD.openai_calls AND NEW.kind='plan' AND NEW.purpose='initial'
  AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=NEW.subject_id AND s.learner_id=NEW.learner_id AND s.setup_protocol=2)
  AND (NEW.openai_calls>1 OR json_extract(NEW.context_snapshot,'$.subjects[0].opening.protocol') IS NOT 2)
BEGIN
  SELECT RAISE(ABORT, 'Classified notebook call requires compatible context');
END;

-- Prior binaries have no capability marker. Leave their lease attempt queued.
CREATE TRIGGER lease_classified_notebook_opening
BEFORE UPDATE OF status ON ai_jobs
WHEN OLD.status='queued' AND NEW.status='leased' AND NEW.kind='plan' AND NEW.purpose='initial'
  AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=NEW.subject_id AND s.learner_id=NEW.learner_id AND s.setup_protocol=2)
  AND (json_extract(NEW.runner,'$.notebookIntentProtocol') IS NOT 2 OR NOT EXISTS(
    SELECT 1 FROM subjects s WHERE s.id=NEW.subject_id AND s.learner_id=NEW.learner_id AND s.status='setup'
  ))
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER keep_classified_notebook_opened
BEFORE UPDATE OF status ON subjects
WHEN OLD.setup_protocol=2 AND OLD.learning_purpose IS NOT NULL AND NEW.status='setup'
BEGIN
  SELECT RAISE(ABORT, 'Classified notebook already opened');
END;
