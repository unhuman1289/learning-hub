ALTER TABLE ai_jobs ADD COLUMN journey_version INTEGER NOT NULL DEFAULT 0
  CHECK(journey_version IN (0,1) AND (journey_version=0 OR language_plan=1));

CREATE TRIGGER lease_language_journey_protocol
BEFORE UPDATE OF status ON ai_jobs
WHEN OLD.status='queued' AND NEW.status='leased' AND NEW.journey_version=1
  AND json_extract(NEW.runner,'$.languageJourneyProtocol') IS NOT 1
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER protect_prepared_language_journey
BEFORE UPDATE OF status ON ai_jobs
WHEN OLD.journey_version=1 AND OLD.status='leased' AND NEW.status IN ('failed','queued','succeeded','cancelled')
  AND EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=OLD.id)
  AND (CASE WHEN NEW.status IN ('succeeded','cancelled') THEN json_type(NEW.outcome,'$.languagePlan.journey') IS NULL
    ELSE json_extract(NEW.outcome,'$.languageJourneyProtocol') IS NOT 1 END)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TABLE language_journeys (
  id TEXT PRIMARY KEY NOT NULL,
  learner_id TEXT NOT NULL,
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  learning_day TEXT NOT NULL,
  job_id TEXT NOT NULL UNIQUE REFERENCES ai_jobs(id),
  title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 120),
  situation TEXT NOT NULL CHECK(length(trim(situation)) BETWEEN 1 AND 500),
  goal TEXT NOT NULL CHECK(length(trim(goal)) BETWEEN 1 AND 300),
  locale TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(learner_id,subject_id,learning_day)
);

CREATE TABLE language_journey_steps (
  journey_id TEXT NOT NULL REFERENCES language_journeys(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 2),
  assignment_id TEXT NOT NULL UNIQUE REFERENCES language_assignments(id) ON DELETE CASCADE,
  label TEXT NOT NULL CHECK(length(trim(label)) BETWEEN 1 AND 120),
  optional INTEGER NOT NULL CHECK(optional IN (0,1)),
  deferred_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
  CHECK(deferred_at IS NULL OR optional=1),
  PRIMARY KEY(journey_id,ordinal)
);

CREATE TRIGGER validate_language_journey_insert
BEFORE INSERT ON language_journeys
WHEN NOT EXISTS(SELECT 1 FROM ai_jobs j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
  WHERE j.id=NEW.job_id AND j.journey_version=1 AND j.kind='plan' AND j.purpose='daily'
    AND j.learner_id=NEW.learner_id AND j.subject_id=NEW.subject_id AND j.learning_day=NEW.learning_day
    AND json_extract(j.context_snapshot,'$.languagePlan.targetLanguage')=NEW.locale)
BEGIN
  SELECT RAISE(ABORT,'Language journey does not match its daily job');
END;

CREATE TRIGGER validate_language_journey_step_insert
BEFORE INSERT ON language_journey_steps
WHEN NOT EXISTS(SELECT 1 FROM language_journeys j JOIN language_assignments a ON a.job_id=j.job_id
  WHERE j.id=NEW.journey_id AND a.id=NEW.assignment_id AND a.learner_id=j.learner_id
    AND a.subject_id=j.subject_id AND a.learning_day=j.learning_day
    AND NEW.optional=(a.skill='speak') AND (NEW.ordinal>0 OR NEW.optional=0))
BEGIN
  SELECT RAISE(ABORT,'Language journey step does not match its assignment');
END;


CREATE TRIGGER protect_language_journey_step_identity
BEFORE UPDATE OF journey_id,ordinal,assignment_id,label,optional ON language_journey_steps
BEGIN
  SELECT RAISE(ABORT,'Cannot change saved language journey step identity');
END;
