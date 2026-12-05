-- Read-only. A nonzero outstanding count means the 0044 Worker still owns work.
SELECT
  EXISTS(SELECT 1 FROM assessment_rollback_fence WHERE id=1) AS submissions_frozen,
  (SELECT count(*) FROM submission_skill_work) AS skill_work,
  NOT EXISTS(SELECT 1 FROM submission_skill_scan WHERE id=1 AND finished=1) AS skill_scan_open,
  (SELECT count(*) FROM assessment_work WHERE phase='handoff') AS handoffs,
  (SELECT count(*) FROM assessment_work w
     WHERE w.phase IN ('linked','settled','stopped')
       AND EXISTS(SELECT 1 FROM attempts a WHERE a.submission_id=w.submission_id
         AND a.learner_id=w.learner_id AND a.status='pending' AND a.current_grade_id IS NULL
         AND NOT EXISTS(SELECT 1 FROM attempts newer WHERE newer.lesson_id=a.lesson_id AND newer.item_id=a.item_id
           AND newer.learner_id=a.learner_id AND newer.attempt_no>a.attempt_no))
       AND (w.legacy_adopted=1 OR NOT EXISTS(SELECT 1 FROM ai_jobs j JOIN submissions s ON s.ai_job_id=j.id
         WHERE s.id=w.submission_id AND s.learner_id=w.learner_id AND s.lesson_id=w.lesson_id
           AND j.id=w.job_id AND j.kind='assess' AND j.purpose='submission' AND j.ref_id=s.id
           AND j.learner_id=w.learner_id AND j.subject_id=w.subject_id
           AND j.dedupe_key='assess:submission:'||w.learner_id||':'||s.id
           AND j.status IN ('queued','leased')
           AND j.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))) ) AS pending_without_compatible_job,
  (SELECT count(*) FROM submissions s
     WHERE s.ai_job_id IS NULL AND s.status IN ('grading','deferred')
       AND unixepoch(s.created_at)+129600>unixepoch('now')
       AND NOT EXISTS(SELECT 1 FROM assessment_work w WHERE w.submission_id=s.id)
       AND EXISTS(SELECT 1 FROM attempts a WHERE a.submission_id=s.id AND a.learner_id=s.learner_id
         AND a.status='pending' AND a.current_grade_id IS NULL
         AND NOT EXISTS(SELECT 1 FROM attempts newer WHERE newer.lesson_id=a.lesson_id AND newer.item_id=a.item_id
           AND newer.learner_id=a.learner_id AND newer.attempt_no>a.attempt_no))) AS unclaimed_recent,
  (SELECT count(*) FROM submissions s
     WHERE s.ai_job_id IS NULL AND s.status IN ('grading','deferred')
       AND coalesce(unixepoch(s.created_at)+129600,0)<=unixepoch('now')
       AND NOT EXISTS(SELECT 1 FROM assessment_work w WHERE w.submission_id=s.id)
       AND EXISTS(SELECT 1 FROM attempts a WHERE a.submission_id=s.id AND a.learner_id=s.learner_id
         AND a.status='pending' AND a.current_grade_id IS NULL
         AND NOT EXISTS(SELECT 1 FROM attempts newer WHERE newer.lesson_id=a.lesson_id AND newer.item_id=a.item_id
           AND newer.learner_id=a.learner_id AND newer.attempt_no>a.attempt_no))) AS unclaimed_expired,
  (SELECT count(*) FROM ai_jobs j JOIN submissions s ON s.id=j.ref_id AND s.learner_id=j.learner_id
     JOIN learning_lessons l ON l.id=s.lesson_id AND l.user_id=s.learner_id AND l.subject_id=j.subject_id
     WHERE j.kind='assess' AND j.purpose='submission' AND j.status IN ('queued','leased')
       AND j.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
       AND j.dedupe_key='assess:submission:'||s.learner_id||':'||s.id
       AND (s.ai_job_id IS NULL OR EXISTS(SELECT 1 FROM assessment_work w
         WHERE w.job_id=j.id AND w.submission_id=s.id AND w.legacy_adopted=1))) AS active_legacy_jobs;
