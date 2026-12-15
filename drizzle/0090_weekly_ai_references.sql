-- The weekly AI reference pilot owns these tables. It does not depend on 0086.
CREATE TABLE weekly_ai_reference_consents (
  subject_id TEXT PRIMARY KEY NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  learner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK(version>0),
  opted_in_at TEXT
);
CREATE INDEX weekly_ai_reference_consents_learner ON weekly_ai_reference_consents(learner_id);

CREATE TABLE weekly_ai_reference_runs (
  week TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('started','verified','unavailable','cancelled')),
  checked_at TEXT,
  added_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE weekly_ai_references (
  release_id INTEGER PRIMARY KEY,
  tag TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL UNIQUE,
  published_at TEXT NOT NULL,
  retrieved_at TEXT NOT NULL
);
CREATE INDEX weekly_ai_references_recent ON weekly_ai_references(published_at DESC);

-- A confirmed public-reference stop invalidates consent and any stale UI command.
CREATE TRIGGER weekly_ai_reference_global_stop_insert AFTER INSERT ON reviewed_public_source_control
WHEN NEW.paused=1 BEGIN
  UPDATE weekly_ai_reference_consents SET opted_in_at=NULL,version=version+1;
END;
CREATE TRIGGER weekly_ai_reference_global_stop_update AFTER UPDATE OF paused ON reviewed_public_source_control
WHEN NEW.paused=1 BEGIN
  UPDATE weekly_ai_reference_consents SET opted_in_at=NULL,version=version+1;
END;
CREATE TRIGGER weekly_ai_reference_profile_stop_insert AFTER INSERT ON reviewed_public_source_grants
WHEN NEW.approved=0 BEGIN
  UPDATE weekly_ai_reference_consents SET opted_in_at=NULL,version=version+1 WHERE learner_id=NEW.learner_id;
END;
CREATE TRIGGER weekly_ai_reference_profile_stop_update AFTER UPDATE OF approved ON reviewed_public_source_grants
WHEN NEW.approved=0 BEGIN
  UPDATE weekly_ai_reference_consents SET opted_in_at=NULL,version=version+1 WHERE learner_id=NEW.learner_id;
END;
