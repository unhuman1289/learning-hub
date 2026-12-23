-- Broaden the existing marked child only for the native lease-bound proof of no reservation.
-- The old queue/lease/apply triggers still enforce one marked child and one reservation.
-- Paid or transport-ambiguous failures are not relabeled or made eligible.
DROP VIEW goal_daily_timeout_parents;

CREATE VIEW goal_daily_timeout_parents AS
SELECT p.id,p.learner_id,p.subject_id,p.learning_day,p.dedupe_key,p.expires_at,
       coalesce(p.ref_id,json_extract(p.context_snapshot,'$.subjects[0].slot.openPrimaryLessonId')) AS prior_lesson_id
FROM ai_jobs p
JOIN subjects s ON s.id=p.subject_id AND s.learner_id=p.learner_id
JOIN user u ON u.id=p.learner_id
WHERE p.status='failed'
  AND p.assignment_protocol=1 AND p.kind='plan' AND p.purpose='daily' AND p.trigger='scheduled'
  AND p.lease_client_id='openai-staging'
  AND p.dedupe_key='plan:daily:'||p.learner_id||':'||p.subject_id||':'||p.learning_day
  AND s.legacy_track IS NULL AND s.system_kind IS NULL AND s.learning_purpose='knowledge'
  AND ((p.id IN (SELECT id FROM goal_daily_retry_holds) AND p.error='Goal daily: OpenAI request timed out'
    AND p.openai_calls=1 AND p.assignment_call_serial=1)
  OR (p.error='Goal daily: verified before provider send' AND p.openai_calls=0 AND p.assignment_call_serial=0
    AND NOT EXISTS(SELECT 1 FROM learning_lessons present WHERE present.user_id=p.learner_id AND present.subject_id=p.subject_id
      AND present.slot='primary' AND present.assigned_date>=p.learning_day)))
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

-- A delayed worker must not overwrite independently established proof.
CREATE TRIGGER protect_goal_presend_proof
BEFORE UPDATE OF error ON ai_jobs
WHEN OLD.status='failed' AND OLD.error IS 'Goal daily: verified before provider send'
  AND OLD.openai_calls=0 AND OLD.assignment_call_serial=0 AND NEW.error IS NOT OLD.error
BEGIN
  SELECT RAISE(IGNORE);
END;
