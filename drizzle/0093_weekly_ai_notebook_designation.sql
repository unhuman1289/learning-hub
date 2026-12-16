-- Local designation is not consent and never changes the general notebook topic.
ALTER TABLE weekly_ai_reference_consents ADD COLUMN ai_designated INTEGER NOT NULL DEFAULT 0 CHECK(ai_designated IN (0,1));

-- A temporary loss of notebook eligibility must not let an old weekly claim
-- authorize a later write, for existing canonical/legacy books or designations.
CREATE TRIGGER weekly_ai_subject_stop AFTER UPDATE OF status,source_scope,source_scope_review_pending,sensitivity,system_kind,learning_purpose,legacy_track,topic_key,learner_id ON subjects
BEGIN
  UPDATE weekly_ai_reference_consents SET opted_in_at=NULL,version=version+1
    WHERE subject_id=NEW.id AND (
      NEW.status IS NOT 'active' OR NEW.source_scope IS NOT 'supplemental' OR NEW.source_scope_review_pending IS NOT 0
      OR NEW.sensitivity IS NOT 'normal' OR NEW.system_kind IS 'explore' OR NEW.learner_id IS NOT OLD.learner_id
      OR ((OLD.topic_key IS 'ai' OR (OLD.topic_key IS NULL AND OLD.legacy_track IS 'AI'))
        AND NOT (NEW.topic_key IS 'ai' OR (NEW.topic_key IS NULL AND NEW.legacy_track IS 'AI')))
      OR NOT (
        NEW.topic_key IS 'ai' OR (NEW.topic_key IS NULL AND NEW.legacy_track IS 'AI')
        OR (ai_designated=1 AND NEW.legacy_track IS NULL AND NEW.system_kind IS NULL AND NEW.learning_purpose IS 'knowledge')
      )
    );
END;

-- Even a guardian link that has been removed by the time the index arrives
-- invalidates the consent captured before the link appeared.
CREATE TRIGGER weekly_ai_guardian_stop_insert AFTER INSERT ON guardians
BEGIN
  UPDATE weekly_ai_reference_consents SET opted_in_at=NULL,version=version+1 WHERE learner_id=NEW.learner_id;
END;
CREATE TRIGGER weekly_ai_guardian_stop_update AFTER UPDATE OF learner_id ON guardians
WHEN NEW.learner_id IS NOT OLD.learner_id BEGIN
  UPDATE weekly_ai_reference_consents SET opted_in_at=NULL,version=version+1 WHERE learner_id=NEW.learner_id;
END;
