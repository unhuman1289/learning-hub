-- Local designation is not consent and never changes the general notebook topic.
ALTER TABLE weekly_ai_reference_consents ADD COLUMN ai_designated INTEGER NOT NULL DEFAULT 0 CHECK(ai_designated IN (0,1));

-- A designated notebook cannot resume a previous authorization after being restricted.
CREATE TRIGGER weekly_ai_designated_subject_stop AFTER UPDATE OF status,source_scope,source_scope_review_pending,sensitivity,system_kind,learning_purpose,legacy_track,learner_id ON subjects
WHEN NEW.status IS NOT 'active' OR NEW.source_scope IS NOT 'supplemental' OR NEW.source_scope_review_pending IS NOT 0
  OR NEW.sensitivity IS NOT 'normal' OR NEW.system_kind IS NOT NULL OR NEW.learning_purpose IS NOT 'knowledge'
  OR NEW.legacy_track IS NOT NULL OR NEW.learner_id IS NOT OLD.learner_id
BEGIN
  UPDATE weekly_ai_reference_consents SET opted_in_at=NULL,version=version+1
    WHERE subject_id=NEW.id AND ai_designated=1;
END;
