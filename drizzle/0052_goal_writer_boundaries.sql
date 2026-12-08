CREATE UNIQUE INDEX goal_initial_job_identity ON ai_jobs(learner_id,subject_id)
  WHERE kind='plan' AND purpose='initial' AND assignment_protocol=1;

-- An overlapping older scheduler must never reserve a goal notebook's initial identity.
CREATE TRIGGER reserve_goal_opening_contract
BEFORE INSERT ON ai_jobs
WHEN NEW.status='queued' AND NEW.kind='plan' AND NEW.purpose='initial' AND EXISTS(
  SELECT 1 FROM subjects s WHERE s.id=NEW.subject_id AND s.learner_id=NEW.learner_id
    AND s.opening_protocol<>NEW.assignment_protocol)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER lease_matching_opening_contract
BEFORE UPDATE OF status ON ai_jobs
WHEN OLD.status='queued' AND NEW.status='leased' AND NEW.kind='plan' AND NEW.purpose='initial' AND EXISTS(
  SELECT 1 FROM subjects s WHERE s.id=NEW.subject_id AND s.learner_id=NEW.learner_id
    AND s.opening_protocol<>NEW.assignment_protocol)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Retain the identity and audit record of any wrong, untouched reservation
-- produced by the pre-fence compatibility candidate.
UPDATE ai_jobs SET status='cancelled',error='Opening writer protocol mismatch'
WHERE kind='plan' AND purpose='initial' AND assignment_protocol=0 AND status='queued'
  AND lease_count=0 AND openai_calls=0 AND speech_calls=0 AND apply_token IS NULL
  AND NOT EXISTS(SELECT 1 FROM learning_lessons WHERE origin_job_id=ai_jobs.id)
  AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id AND s.opening_protocol=1);

CREATE TRIGGER reserve_goal_assignment_no_speech
BEFORE UPDATE OF speech_calls ON ai_jobs
WHEN OLD.assignment_protocol=1 AND NEW.speech_calls>OLD.speech_calls
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER reserve_matching_opening_contract
BEFORE UPDATE OF apply_token,openai_calls,speech_calls ON ai_jobs
WHEN NEW.kind='plan' AND NEW.purpose='initial'
  AND (NEW.apply_token IS NOT OLD.apply_token OR NEW.openai_calls>OLD.openai_calls OR NEW.speech_calls>OLD.speech_calls)
  AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=NEW.subject_id AND s.learner_id=NEW.learner_id
    AND s.opening_protocol<>NEW.assignment_protocol)
BEGIN
  SELECT RAISE(IGNORE);
END;
