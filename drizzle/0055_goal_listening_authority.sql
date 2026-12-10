-- A durable approval version, distinct from the ordinary lesson concurrency revision.
ALTER TABLE subjects ADD COLUMN goal_listen_epoch INTEGER NOT NULL DEFAULT 0 CHECK (goal_listen_epoch>=0);
CREATE TRIGGER subject_goal_listen_epoch AFTER UPDATE OF learner_id,title,goal,curriculum,instructions,opening_brief,level,limits,learning_purpose,target_language,legacy_track,source_scope,source_scope_review_pending,sensitivity,status,system_kind ON subjects
WHEN NEW.learner_id IS NOT OLD.learner_id OR NEW.title IS NOT OLD.title OR NEW.goal IS NOT OLD.goal
  OR NEW.curriculum IS NOT OLD.curriculum OR NEW.instructions IS NOT OLD.instructions
  OR NEW.opening_brief IS NOT OLD.opening_brief OR NEW.level IS NOT OLD.level OR NEW.limits IS NOT OLD.limits
  OR NEW.learning_purpose IS NOT OLD.learning_purpose OR NEW.target_language IS NOT OLD.target_language
  OR NEW.legacy_track IS NOT OLD.legacy_track OR NEW.source_scope IS NOT OLD.source_scope
  OR NEW.source_scope_review_pending IS NOT OLD.source_scope_review_pending
  OR NEW.sensitivity IS NOT OLD.sensitivity OR NEW.status IS NOT OLD.status OR NEW.system_kind IS NOT OLD.system_kind
BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE id=NEW.id;
END;
CREATE TRIGGER goal_listen_guardian_added AFTER INSERT ON guardians BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE learner_id=NEW.learner_id;
END;
CREATE TRIGGER goal_listen_guardian_removed AFTER DELETE ON guardians BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE learner_id=OLD.learner_id;
END;
CREATE TRIGGER goal_listen_guardian_reassigned AFTER UPDATE OF learner_id ON guardians
WHEN NEW.learner_id IS NOT OLD.learner_id BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE learner_id IN (OLD.learner_id,NEW.learner_id);
END;
CREATE TRIGGER goal_listen_profile_role_changed AFTER UPDATE OF role ON learner_settings
WHEN NEW.role IS NOT OLD.role BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE learner_id=NEW.user_id;
END;
CREATE TRIGGER goal_listen_tts_changed AFTER UPDATE OF tts_enabled ON ai_subject_controls
WHEN NEW.tts_enabled IS NOT OLD.tts_enabled BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE id=NEW.subject_id;
END;
CREATE TRIGGER goal_listen_user_status_changed AFTER UPDATE OF status ON user
WHEN NEW.status IS NOT OLD.status BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE learner_id=NEW.id;
END;
CREATE TRIGGER goal_listen_profile_removed AFTER DELETE ON learner_settings BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE learner_id=OLD.user_id;
END;
CREATE TRIGGER goal_listen_tts_disabled_on_insert AFTER INSERT ON ai_subject_controls
WHEN NEW.tts_enabled<>1 BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE id=NEW.subject_id;
END;
CREATE TRIGGER goal_listen_tts_reset_on_delete AFTER DELETE ON ai_subject_controls
WHEN OLD.tts_enabled<>1 BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE id=OLD.subject_id;
END;
CREATE TRIGGER goal_listen_skill_definition_changed AFTER UPDATE OF key,name,description,status,learner_id,subject_id ON skills
WHEN NEW.key IS NOT OLD.key OR NEW.name IS NOT OLD.name OR NEW.description IS NOT OLD.description
  OR NEW.status IS NOT OLD.status OR NEW.learner_id IS NOT OLD.learner_id OR NEW.subject_id IS NOT OLD.subject_id
BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1
  WHERE (id=NEW.subject_id AND learner_id=NEW.learner_id) OR (id=OLD.subject_id AND learner_id=OLD.learner_id);
END;
CREATE TRIGGER goal_listen_skill_removed AFTER DELETE ON skills BEGIN
  UPDATE subjects SET goal_listen_epoch=goal_listen_epoch+1 WHERE id=OLD.subject_id AND learner_id=OLD.learner_id;
END;
