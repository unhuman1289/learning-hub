ALTER TABLE ai_jobs ADD COLUMN language_plan INTEGER NOT NULL DEFAULT 0 CHECK(language_plan IN (0,1));

CREATE TRIGGER lease_language_plan_protocol
BEFORE UPDATE OF status ON ai_jobs
WHEN OLD.status='queued' AND NEW.status='leased' AND NEW.language_plan=1
  AND json_extract(NEW.runner,'$.languagePlanProtocol') IS NOT 1
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER protect_prepared_language_plan
BEFORE UPDATE OF status ON ai_jobs
WHEN OLD.language_plan=1 AND OLD.status='leased' AND NEW.status IN ('failed','queued')
  AND EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=OLD.id)
  AND json_extract(NEW.outcome,'$.languagePlanProtocol') IS NOT 1
BEGIN
  SELECT RAISE(IGNORE);
END;

ALTER TABLE learning_lessons ADD COLUMN language_skill TEXT CHECK(
  language_skill IS NULL OR (language_skill IN ('read','write','listen') AND slot='primary' AND package_version='3')
);

DROP INDEX learning_lessons_v2_slot_day_unique;
CREATE UNIQUE INDEX learning_lessons_v2_slot_day_unique
  ON learning_lessons(user_id,subject_id,assigned_date,slot)
  WHERE package_version IN ('2','3') AND slot IN ('primary','review') AND language_skill IS NULL;
CREATE UNIQUE INDEX learning_lessons_language_slot_day_unique
  ON learning_lessons(user_id,subject_id,assigned_date,language_skill)
  WHERE slot='primary' AND language_skill IS NOT NULL;

CREATE TABLE language_assignments (
  id TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL,
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  learning_day TEXT NOT NULL,
  slot TEXT NOT NULL DEFAULT 'primary' CHECK(slot='primary'),
  skill TEXT NOT NULL CHECK(skill IN ('read','write','listen','speak')),
  job_id TEXT NOT NULL REFERENCES ai_jobs(id),
  reader_lesson_id TEXT UNIQUE REFERENCES learning_lessons(id),
  scenario TEXT,
  est_minutes INTEGER NOT NULL CHECK(est_minutes BETWEEN 1 AND 45),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(learner_id,subject_id,learning_day,slot,skill),
  UNIQUE(job_id,skill),
  CHECK((skill='speak' AND reader_lesson_id IS NULL AND scenario IS NOT NULL AND json_valid(scenario)) OR
    (skill<>'speak' AND reader_lesson_id IS NOT NULL AND scenario IS NULL AND completed_at IS NULL))
);

CREATE INDEX language_assignments_lane
  ON language_assignments(learner_id,subject_id,skill,learning_day DESC);

CREATE TABLE daily_manual_requests (
  learner_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES ai_jobs(id),
  PRIMARY KEY(learner_id,request_id)
);

CREATE TRIGGER language_primary_insert_fence
BEFORE INSERT ON learning_lessons
WHEN NEW.slot='primary' AND NEW.package_version IN ('2','3') AND (
  EXISTS(SELECT 1 FROM learning_lessons l
    WHERE l.user_id=NEW.user_id AND l.subject_id=NEW.subject_id AND l.assigned_date=NEW.assigned_date
      AND l.slot='primary' AND l.package_version IN ('2','3')
      AND (l.language_skill IS NULL)<>(NEW.language_skill IS NULL))
  OR (NEW.language_skill IS NULL AND EXISTS(SELECT 1 FROM language_assignments a
    WHERE a.learner_id=NEW.user_id AND a.subject_id=NEW.subject_id AND a.learning_day=NEW.assigned_date))
)
BEGIN
  SELECT RAISE(ABORT,'Cannot mix single and language primary assignments');
END;

CREATE TRIGGER language_primary_update_fence
BEFORE UPDATE OF user_id,subject_id,assigned_date,slot,language_skill,package_version ON learning_lessons
WHEN EXISTS(SELECT 1 FROM language_assignments WHERE reader_lesson_id=OLD.id)
  OR (NEW.slot='primary' AND NEW.package_version IN ('2','3') AND (
    EXISTS(SELECT 1 FROM learning_lessons l
      WHERE l.id<>OLD.id AND l.user_id=NEW.user_id AND l.subject_id=NEW.subject_id AND l.assigned_date=NEW.assigned_date
        AND l.slot='primary' AND l.package_version IN ('2','3')
        AND (l.language_skill IS NULL)<>(NEW.language_skill IS NULL))
    OR (NEW.language_skill IS NULL AND EXISTS(SELECT 1 FROM language_assignments a
      WHERE a.learner_id=NEW.user_id AND a.subject_id=NEW.subject_id AND a.learning_day=NEW.assigned_date))
  ))
BEGIN
  SELECT RAISE(ABORT,'Cannot move or mix a language primary assignment');
END;

CREATE TRIGGER validate_language_assignment_insert
BEFORE INSERT ON language_assignments
WHEN NOT EXISTS(SELECT 1 FROM subjects s JOIN ai_jobs j ON j.subject_id=s.id AND j.learner_id=s.learner_id
  WHERE s.id=NEW.subject_id AND s.learner_id=NEW.learner_id AND s.learning_purpose='language'
    AND j.id=NEW.job_id AND j.kind='plan' AND j.purpose='daily' AND j.learning_day=NEW.learning_day)
  OR EXISTS(SELECT 1 FROM learning_lessons l
    WHERE l.user_id=NEW.learner_id AND l.subject_id=NEW.subject_id AND l.assigned_date=NEW.learning_day
      AND l.slot='primary' AND l.package_version IN ('2','3') AND l.language_skill IS NULL)
  OR (NEW.reader_lesson_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM learning_lessons l
    WHERE l.id=NEW.reader_lesson_id AND l.user_id=NEW.learner_id AND l.subject_id=NEW.subject_id
      AND l.assigned_date=NEW.learning_day AND l.slot='primary' AND l.language_skill=NEW.skill AND l.origin_job_id=NEW.job_id))
BEGIN
  SELECT RAISE(ABORT,'Language assignment does not match its saved artifact');
END;
