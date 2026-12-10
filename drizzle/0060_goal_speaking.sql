-- A scheduled Goal job may save one optional Speak exercise beside the single primary lesson it wrote that day.
-- Only this exact pairing is newly allowed: the Speak row and the primary come from the same Goal daily job.
-- Every other mix of single and language primaries on a day is still refused, and no saved row is changed.
DROP TRIGGER validate_language_assignment_insert;
CREATE TRIGGER validate_language_assignment_insert
BEFORE INSERT ON language_assignments
WHEN NOT EXISTS(SELECT 1 FROM subjects s JOIN ai_jobs j ON j.subject_id=s.id AND j.learner_id=s.learner_id
  WHERE s.id=NEW.subject_id AND s.learner_id=NEW.learner_id AND s.learning_purpose='language'
    AND j.id=NEW.job_id AND j.kind='plan' AND j.purpose='daily' AND j.learning_day=NEW.learning_day)
  OR (EXISTS(SELECT 1 FROM learning_lessons l
    WHERE l.user_id=NEW.learner_id AND l.subject_id=NEW.subject_id AND l.assigned_date=NEW.learning_day
      AND l.slot='primary' AND l.package_version IN ('2','3') AND l.language_skill IS NULL)
    AND NOT (NEW.skill='speak' AND NEW.reader_lesson_id IS NULL
      AND EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=NEW.job_id AND j.assignment_protocol=1 AND j.language_plan=0)
      AND NOT EXISTS(SELECT 1 FROM learning_lessons l
        WHERE l.user_id=NEW.learner_id AND l.subject_id=NEW.subject_id AND l.assigned_date=NEW.learning_day
          AND l.slot='primary' AND l.package_version IN ('2','3') AND l.language_skill IS NULL
          AND l.origin_job_id IS NOT NEW.job_id)))
  OR (NEW.reader_lesson_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM learning_lessons l
    WHERE l.id=NEW.reader_lesson_id AND l.user_id=NEW.learner_id AND l.subject_id=NEW.subject_id
      AND l.assigned_date=NEW.learning_day AND l.slot='primary' AND l.language_skill=NEW.skill AND l.origin_job_id=NEW.job_id))
BEGIN
  SELECT RAISE(ABORT,'Language assignment does not match its saved artifact');
END;
