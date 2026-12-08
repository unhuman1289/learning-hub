-- Historical jobs keep their wire format. New jobs use the existing lesson writer and slots.
ALTER TABLE subjects ADD COLUMN opening_protocol INTEGER NOT NULL DEFAULT 0
  CHECK(opening_protocol IN (0,1) AND (opening_protocol=0 OR (setup_protocol=1 AND legacy_track IS NULL AND system_kind IS NULL)));
ALTER TABLE ai_jobs ADD COLUMN assignment_protocol INTEGER NOT NULL DEFAULT 0
  CHECK(assignment_protocol IN (0,1) AND (assignment_protocol=0 OR
    (kind='plan' AND purpose IN ('initial','daily','request') AND subject_id IS NOT NULL AND language_plan=0 AND journey_version=0)));
ALTER TABLE ai_jobs ADD COLUMN assignment_call_serial INTEGER NOT NULL DEFAULT 0 CHECK(assignment_call_serial>=0);

CREATE UNIQUE INDEX goal_daily_job_key ON ai_jobs(learner_id,subject_id,learning_day,(dedupe_key LIKE '%:r1'))
  WHERE kind='plan' AND purpose='daily' AND assignment_protocol=1;

-- Neither generation can reserve the slot after the other. The scheduler alone
-- supplies the original key plus :r1 when the original has no delivery.
CREATE TRIGGER reserve_goal_daily_slot
BEFORE INSERT ON ai_jobs
WHEN NEW.kind='plan' AND NEW.purpose='daily' AND NEW.subject_id IS NOT NULL
  AND EXISTS(SELECT 1 FROM ai_jobs j WHERE j.kind='plan' AND j.purpose='daily'
    AND j.learner_id=NEW.learner_id AND j.subject_id=NEW.subject_id AND j.learning_day=NEW.learning_day
    AND (j.assignment_protocol=1 OR NEW.assignment_protocol=1)
    AND NOT (NEW.assignment_protocol=1 AND NEW.dedupe_key=j.dedupe_key||':r1' AND j.dedupe_key NOT LIKE '%:r1'
      AND j.status IN ('failed','expired') AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.origin_job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM language_assignments a WHERE a.job_id=j.id)))
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER protect_assignment_protocol
BEFORE UPDATE OF assignment_protocol,kind,purpose,learner_id,subject_id,learning_day ON ai_jobs
WHEN NEW.assignment_protocol<>OLD.assignment_protocol OR (OLD.assignment_protocol=1 AND
  (NEW.kind IS NOT OLD.kind OR NEW.purpose IS NOT OLD.purpose OR NEW.learner_id IS NOT OLD.learner_id
    OR NEW.subject_id IS NOT OLD.subject_id OR (OLD.purpose='daily' AND NEW.learning_day<>OLD.learning_day)))
BEGIN
  SELECT RAISE(ABORT,'Cannot move an assignment job between contracts or slots');
END;

CREATE TRIGGER protect_goal_opening_protocol
BEFORE UPDATE OF opening_protocol ON subjects WHEN OLD.opening_protocol<>NEW.opening_protocol
BEGIN
  SELECT RAISE(ABORT,'Cannot change the notebook opening protocol');
END;

CREATE TRIGGER lease_goal_assignment_protocol
BEFORE UPDATE OF status ON ai_jobs
WHEN OLD.status='queued' AND NEW.status='leased' AND NEW.assignment_protocol=1
  AND json_extract(NEW.runner,'$.goalAssignmentProtocol') IS NOT 1
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER reserve_goal_assignment_call
BEFORE UPDATE OF openai_calls,assignment_call_serial ON ai_jobs
WHEN OLD.assignment_protocol=1 AND (NEW.openai_calls<>OLD.openai_calls OR NEW.assignment_call_serial<>OLD.assignment_call_serial)
  AND (OLD.status<>'leased' OR json_extract(OLD.context_snapshot,'$.goalAssignment.protocol') IS NOT 1
    OR NEW.openai_calls<>OLD.openai_calls+1 OR NEW.assignment_call_serial<>NEW.openai_calls
    OR NEW.openai_calls>CASE WHEN OLD.purpose='initial' THEN 1 ELSE 2 END)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER claim_goal_assignment_protocol
BEFORE UPDATE OF apply_token ON ai_jobs
WHEN OLD.assignment_protocol=1 AND NEW.apply_token IS NOT NULL AND NEW.apply_token<>coalesce(OLD.apply_token,'')
  AND (NEW.apply_token NOT LIKE 'goal-v1:%' OR json_extract(OLD.context_snapshot,'$.goalAssignment.protocol') IS NOT 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER store_prepared_goal_assignment
BEFORE INSERT ON prepared_daily_plans
WHEN EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=NEW.job_id AND j.assignment_protocol=1)
  AND json_extract(NEW.result,'$.goalAssignment.protocol') IS NOT 1
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER protect_prepared_goal_assignment
BEFORE UPDATE OF status ON ai_jobs
WHEN OLD.assignment_protocol=1 AND OLD.status='leased' AND NEW.status<>'leased'
  AND EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=OLD.id)
  AND json_extract(NEW.outcome,'$.goalAssignment.protocol') IS NOT 1
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER protect_goal_assignment_preparation_delete
BEFORE DELETE ON prepared_daily_plans
WHEN EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=OLD.job_id AND j.assignment_protocol=1 AND j.status='leased')
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TABLE goal_assignments (
  lesson_id TEXT PRIMARY KEY NOT NULL REFERENCES learning_lessons(id) ON DELETE CASCADE,
  learner_id TEXT NOT NULL,
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  job_id TEXT NOT NULL UNIQUE REFERENCES ai_jobs(id),
  metadata TEXT NOT NULL CHECK(length(metadata)<=18000 AND json_valid(metadata) AND json_extract(metadata,'$.protocol') IS 1),
  metadata_hash TEXT NOT NULL CHECK(length(metadata_hash)=64 AND metadata_hash NOT GLOB '*[^0-9a-f]*')
);

CREATE TRIGGER validate_goal_assignment_scope
BEFORE INSERT ON goal_assignments
WHEN NOT EXISTS(SELECT 1 FROM learning_lessons l JOIN ai_jobs j ON j.id=l.origin_job_id
  JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id
  WHERE l.id=NEW.lesson_id AND l.user_id=NEW.learner_id AND l.subject_id=NEW.subject_id AND j.id=NEW.job_id
    AND j.learner_id=NEW.learner_id AND j.subject_id=NEW.subject_id AND j.assignment_protocol=1
    AND j.learning_day=l.assigned_date AND l.package_version='3' AND l.language_skill IS NULL
    AND l.slot=CASE WHEN j.purpose='request' THEN 'extra' ELSE 'primary' END)
BEGIN
  SELECT RAISE(ABORT,'Goal assignment does not match the saved lesson and job');
END;

CREATE TRIGGER protect_goal_assignment_metadata
BEFORE UPDATE ON goal_assignments
BEGIN
  SELECT RAISE(ABORT,'Cannot edit saved assignment metadata');
END;

CREATE TRIGGER goal_opening_requires_assignment
BEFORE UPDATE OF status ON subjects
WHEN NEW.opening_protocol=1 AND NEW.status='active' AND OLD.status<>'active'
  AND NOT EXISTS(SELECT 1 FROM goal_assignments a JOIN ai_jobs j ON j.id=a.job_id
    WHERE a.learner_id=NEW.learner_id AND a.subject_id=NEW.id AND j.purpose='initial')
BEGIN
  SELECT RAISE(ABORT,'Opening requires a saved initial assignment');
END;

CREATE TRIGGER validate_goal_assignment_items
BEFORE INSERT ON goal_assignments
WHEN json_type(NEW.metadata,'$.steps') IS NOT 'array'
  OR json_array_length(NEW.metadata,'$.steps') NOT BETWEEN 1 AND 8
  OR EXISTS(SELECT 1 FROM json_each(NEW.metadata,'$.steps') step
    WHERE json_type(step.value,'$.id') IS NOT 'text' OR json_type(step.value,'$.items') IS NOT 'array'
      OR json_array_length(step.value,'$.items')<1)
  OR (SELECT count(DISTINCT json_extract(value,'$.id')) FROM json_each(NEW.metadata,'$.steps'))
    <>json_array_length(NEW.metadata,'$.steps')
  OR (SELECT count(*) FROM json_each(NEW.metadata,'$.steps') step,json_each(step.value,'$.items') item)
    <>(SELECT count(*) FROM lesson_items WHERE lesson_id=NEW.lesson_id AND origin='plan')
  OR (SELECT count(DISTINCT json_extract(item.value,'$.id')) FROM json_each(NEW.metadata,'$.steps') step,json_each(step.value,'$.items') item)
    <>(SELECT count(*) FROM lesson_items WHERE lesson_id=NEW.lesson_id AND origin='plan')
  OR EXISTS(SELECT 1 FROM json_each(NEW.metadata,'$.steps') step,json_each(step.value,'$.items') item
    WHERE NOT EXISTS(SELECT 1 FROM lesson_items i WHERE i.lesson_id=NEW.lesson_id AND i.learner_id=NEW.learner_id
      AND i.subject_id=NEW.subject_id AND i.origin='plan' AND i.item_id=json_extract(item.value,'$.id')
      AND EXISTS(SELECT 1 FROM json_each(i.skill_ids) sk WHERE sk.value=json_extract(item.value,'$.skill'))
      AND CASE json_extract(item.value,'$.modality') WHEN 'listen' THEN i.stimulus='audio'
        WHEN 'domain' THEN i.stimulus='text' WHEN 'read' THEN i.stimulus='text' WHEN 'write' THEN i.stimulus='text' ELSE 0 END))
BEGIN
  SELECT RAISE(ABORT,'Assignment steps do not describe the saved items');
END;
