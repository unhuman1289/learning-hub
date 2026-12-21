-- Keep the existing job identity and backup fields. A recovery's key has its
-- own suffix, while ref_id still names the previous lesson for older readers.
-- These guards remain installed on binary rollback.
CREATE VIEW goal_daily_retry_holds AS
SELECT j.id,j.learner_id,j.subject_id,j.learning_day,j.dedupe_key,j.status,j.error,j.openai_calls,j.assignment_call_serial,
       j.expires_at,j.validation_failures,j.speech_calls,j.outcome,j.apply_token,j.result_hash,
       j.lease_token_sha256,j.lease_expires_at,j.finished_at,j.adaptive,j.runner,j.context_snapshot,j.ref_id
FROM ai_jobs j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
WHERE j.assignment_protocol=1 AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled'
  AND j.lease_client_id='openai-staging' AND j.openai_calls>0 AND j.status IN ('failed','expired')
  AND j.dedupe_key='plan:daily:'||j.learner_id||':'||j.subject_id||':'||j.learning_day
  AND s.legacy_track IS NULL AND s.system_kind IS NULL AND s.learning_purpose='knowledge'
  AND (j.error IN ('Goal daily: OpenAI request timed out','OpenAI request timed out','OpenAI request transport failed')
    OR (j.error IS NULL OR (j.error NOT GLOB 'OpenAI HTTP [0-9][0-9][0-9]*'
      AND j.error NOT GLOB 'OpenAI response status: failed*'
      AND j.error NOT GLOB 'OpenAI response status: incomplete*'
      AND j.error NOT GLOB 'OpenAI response status: cancelled*' AND j.error NOT IN (
        'Đã dùng hết 2 lần gọi OpenAI; lượt xử lý không hoàn thành.',
        'OpenAI declined this response','OpenAI response was not valid JSON','OpenAI schema preparation failed'))));

-- Provenance comes from the native lease-bound failure update. An old diagnostic
-- after a generic failure is deliberately outside this view.
CREATE VIEW goal_daily_timeout_parents AS
SELECT p.id,p.learner_id,p.subject_id,p.learning_day,p.dedupe_key,p.expires_at,
       coalesce(p.ref_id,json_extract(p.context_snapshot,'$.subjects[0].slot.openPrimaryLessonId')) AS prior_lesson_id
FROM goal_daily_retry_holds p
JOIN subjects s ON s.id=p.subject_id AND s.learner_id=p.learner_id
JOIN user u ON u.id=p.learner_id
WHERE p.status='failed' AND p.error='Goal daily: OpenAI request timed out' AND p.openai_calls=1 AND p.assignment_call_serial=1
  AND p.adaptive=1 AND p.speech_calls=0 AND p.validation_failures=0 AND p.outcome IS NULL
  AND p.apply_token IS NULL AND p.result_hash IS NULL AND p.finished_at IS NOT NULL
  AND p.lease_token_sha256 IS NULL AND p.lease_expires_at IS NULL
  AND json_extract(p.runner,'$.goalAssignmentProtocol')=1
  AND json_extract(p.context_snapshot,'$.goalAssignment.protocol')=1
  AND json_extract(p.context_snapshot,'$.goalAssignment.cutoffPolicy')='submission'
  AND json_array_length(p.context_snapshot,'$.subjects')=1
  AND json_extract(p.context_snapshot,'$.subjects[0].subjectId')=p.subject_id
  AND json_extract(p.context_snapshot,'$.subjects[0].slot.eligibleForPrimary') IS 1
  AND s.status='active' AND u.status='active' AND s.source_scope_review_pending=0
  AND s.revision=json_extract(p.context_snapshot,'$.subjects[0].revision')
  AND (SELECT l.id FROM learning_lessons l WHERE l.user_id=p.learner_id AND l.subject_id=p.subject_id
    AND l.slot='primary' AND l.package_version IN ('2','3') ORDER BY l.assigned_date DESC,l.updated DESC,l.id DESC LIMIT 1)
    IS json_extract(p.context_snapshot,'$.subjects[0].slot.openPrimaryLessonId')
  AND (s.source_scope IS 'notebook')=(json_extract(p.context_snapshot,'$.subjects[0].sourceScope') IS 'notebook')
  AND (s.source_scope IS NOT 'notebook' OR EXISTS(SELECT 1 FROM knowledge_versions
    WHERE status='active' AND seq=json_extract(p.context_snapshot,'$.knowledge.versionSeq')))
  AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=p.id)
  AND NOT EXISTS(SELECT 1 FROM learning_lessons WHERE origin_job_id=p.id)
  AND NOT EXISTS(SELECT 1 FROM goal_assignments WHERE job_id=p.id)
  AND NOT EXISTS(SELECT 1 FROM language_assignments WHERE job_id=p.id);

DROP TRIGGER reserve_goal_daily_slot;
CREATE TRIGGER reserve_goal_daily_slot
BEFORE INSERT ON ai_jobs
WHEN NEW.kind='plan' AND NEW.purpose='daily' AND NEW.subject_id IS NOT NULL
  AND EXISTS(SELECT 1 FROM ai_jobs j WHERE j.kind='plan' AND j.purpose='daily'
    AND j.learner_id=NEW.learner_id AND j.subject_id=NEW.subject_id AND j.learning_day=NEW.learning_day
    AND (j.assignment_protocol=1 OR NEW.assignment_protocol=1)
    AND NOT (NEW.assignment_protocol=1 AND j.dedupe_key NOT LIKE '%:r1'
      AND (NEW.dedupe_key=j.dedupe_key||':r1' OR (
        NEW.dedupe_key=j.dedupe_key||':goal-timeout:r1' AND j.assignment_protocol=1))
      AND j.status IN ('failed','expired') AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.origin_job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM language_assignments a WHERE a.job_id=j.id)))
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Older Cron writers do not know about the hold, even if they started before
-- the timeout was recorded. Preserve existing rows and carry no new dispatch authority.
CREATE TRIGGER hold_unmarked_goal_daily_retry
BEFORE INSERT ON ai_jobs
WHEN NEW.kind='plan' AND NEW.purpose='daily' AND NEW.trigger='scheduled'
  AND NEW.assignment_protocol=1 AND NEW.status='queued'
  AND EXISTS(SELECT 1 FROM goal_daily_retry_holds p WHERE NEW.dedupe_key=p.dedupe_key||':r1'
    AND NEW.learner_id=p.learner_id AND NEW.subject_id=p.subject_id AND NEW.learning_day=p.learning_day)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE VIEW goal_daily_timeout_children AS
SELECT c.id,c.openai_calls,c.lease_client_id,c.lease_expires_at,c.expires_at,c.lease_token_sha256,c.status,
       c.context_snapshot,c.ref_id,c.created_at
FROM ai_jobs c JOIN goal_daily_timeout_parents p
  ON c.dedupe_key=p.dedupe_key||':goal-timeout:r1' AND c.learner_id=p.learner_id AND c.subject_id=p.subject_id
    AND c.learning_day=p.learning_day AND c.ref_id IS p.prior_lesson_id AND c.expires_at=p.expires_at
WHERE c.kind='plan' AND c.purpose='daily' AND c.trigger='scheduled' AND c.assignment_protocol=1
  AND c.adaptive=1 AND c.created_at<c.expires_at
  AND NOT EXISTS(SELECT 1 FROM ai_jobs other WHERE other.learner_id=p.learner_id AND other.subject_id=p.subject_id
    AND other.learning_day=p.learning_day AND other.kind='plan' AND other.purpose='daily' AND other.id NOT IN (p.id,c.id));

CREATE TRIGGER reserve_goal_daily_timeout_call
BEFORE UPDATE OF openai_calls,assignment_call_serial ON ai_jobs
WHEN OLD.assignment_protocol=1 AND OLD.kind='plan' AND OLD.purpose='daily' AND OLD.trigger='scheduled'
  AND NEW.openai_calls>OLD.openai_calls AND (
    (OLD.dedupe_key LIKE '%:goal-timeout:r1' AND (
      NEW.openai_calls<>1 OR NOT EXISTS(SELECT 1 FROM goal_daily_timeout_children c WHERE c.id=OLD.id
        AND c.lease_client_id='openai-staging' AND c.lease_token_sha256 IS NOT NULL
        AND c.lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
        AND c.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND c.created_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        AND json_extract(c.context_snapshot,'$.subjects[0].slot.eligibleForPrimary') IS 1)))
    OR EXISTS(SELECT 1 FROM goal_daily_retry_holds p WHERE OLD.dedupe_key=p.dedupe_key||':r1'
      AND OLD.learner_id=p.learner_id AND OLD.subject_id=p.subject_id AND OLD.learning_day=p.learning_day))
BEGIN
  SELECT RAISE(IGNORE);
END;

-- A rolled-back native consumer still validates ordinary Goal context. Fence
-- its commit with the recovery lineage and one recorded reservation as well.
CREATE TRIGGER claim_goal_daily_timeout_result
BEFORE UPDATE OF apply_token ON ai_jobs
WHEN OLD.assignment_protocol=1 AND OLD.kind='plan' AND OLD.purpose='daily' AND OLD.trigger='scheduled'
  AND NEW.apply_token IS NOT NULL AND NEW.apply_token IS NOT OLD.apply_token
  AND ((OLD.openai_calls=0 AND EXISTS(SELECT 1 FROM goal_daily_retry_holds p WHERE OLD.dedupe_key=p.dedupe_key||':r1'
    AND OLD.learner_id=p.learner_id AND OLD.subject_id=p.subject_id AND OLD.learning_day=p.learning_day))
    OR (OLD.dedupe_key LIKE '%:goal-timeout:r1' AND NOT EXISTS(SELECT 1 FROM goal_daily_timeout_children c WHERE c.id=OLD.id AND c.status='leased'
    AND c.openai_calls=1 AND c.lease_client_id='openai-staging' AND c.lease_token_sha256 IS NOT NULL
    AND c.lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
    AND c.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND c.created_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    AND json_extract(c.context_snapshot,'$.subjects[0].slot.eligibleForPrimary') IS 1)))
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER lease_goal_daily_timeout_native
BEFORE UPDATE OF status ON ai_jobs
WHEN OLD.assignment_protocol=1 AND OLD.kind='plan' AND OLD.purpose='daily' AND OLD.trigger='scheduled'
  AND OLD.status='queued' AND NEW.status='leased'
  AND ((OLD.dedupe_key LIKE '%:goal-timeout:r1' AND NEW.lease_client_id IS NOT 'openai-staging')
    OR EXISTS(SELECT 1 FROM goal_daily_retry_holds p WHERE OLD.dedupe_key=p.dedupe_key||':r1'
      AND OLD.learner_id=p.learner_id AND OLD.subject_id=p.subject_id AND OLD.learning_day=p.learning_day))
BEGIN
  SELECT RAISE(IGNORE);
END;
