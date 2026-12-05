CREATE TABLE assessment_work (
  seq INTEGER PRIMARY KEY,
  submission_id TEXT NOT NULL UNIQUE REFERENCES submissions(id),
  learner_id TEXT NOT NULL,
  lesson_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  needs_vision INTEGER NOT NULL CHECK (needs_vision IN (0,1)),
  legacy_adopted INTEGER NOT NULL DEFAULT 0 CHECK (legacy_adopted IN (0,1)),
  phase TEXT NOT NULL CHECK (phase IN ('handoff','linked','settled','stopped')),
  due_at INTEGER,
  handoff_deadline INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 8),
  token TEXT,
  lease_until INTEGER,
  job_id TEXT UNIQUE REFERENCES ai_jobs(id),
  job_expires_at INTEGER,
  slot INTEGER CHECK (slot BETWEEN 1 AND 16),
  sends INTEGER NOT NULL DEFAULT 0 CHECK (sends BETWEEN 0 AND 8),
  reason TEXT,
  CHECK ((token IS NULL) = (lease_until IS NULL)),
  CHECK (token IS NULL OR (due_at IS NOT NULL AND (
    (phase = 'handoff' AND due_at < lease_until)
    OR (phase = 'linked' AND due_at = lease_until)
  ))),
  CHECK ((due_at IS NOT NULL) = (phase IN ('handoff','linked'))),
  CHECK ((job_id IS NOT NULL) = (phase IN ('linked','settled'))),
  CHECK ((job_id IS NULL) = (job_expires_at IS NULL)),
  CHECK ((slot IS NOT NULL) = (phase = 'linked'))
);

CREATE INDEX assessment_work_handoff_due ON assessment_work(due_at,seq) WHERE phase='handoff';
CREATE INDEX assessment_work_linked_due ON assessment_work(due_at,seq) WHERE phase='linked';
CREATE UNIQUE INDEX assessment_work_slot ON assessment_work(slot) WHERE slot IS NOT NULL;

CREATE TABLE assessment_admission (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_probe INTEGER NOT NULL,
  holder TEXT NOT NULL,
  full_day TEXT,
  full_cap INTEGER,
  total INTEGER,
  learner_used INTEGER,
  CHECK ((full_day IS NULL) = (full_cap IS NULL))
);

CREATE TABLE submission_skill_work (
  submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  learner_id TEXT NOT NULL,
  lesson_id TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  generation TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  PRIMARY KEY (submission_id, skill_id)
);

CREATE INDEX submission_skill_work_due ON submission_skill_work(due_at, submission_id, skill_id);

CREATE INDEX submissions_unlinked_assessment ON submissions(created_at, id)
  WHERE ai_job_id IS NULL AND status IN ('grading','deferred');

CREATE TABLE assessment_rollback_fence (
  id INTEGER PRIMARY KEY CHECK (id = 1)
);

ALTER TABLE submissions ADD COLUMN skill_recovery_seeded INTEGER NOT NULL DEFAULT 0 CHECK(skill_recovery_seeded IN (0,1));

CREATE INDEX submissions_skill_scan ON submissions(created_at, id);

CREATE TABLE submission_skill_scan (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  cursor_at TEXT NOT NULL,
  cursor_id TEXT NOT NULL,
  finished INTEGER NOT NULL DEFAULT 0 CHECK (finished IN (0,1))
);

-- On return from a rollback, admit evidence saved by the prior Worker during
-- its own recent window. Never reuse the previous transition's completed cursor.
CREATE TRIGGER reset_skill_scan_on_reopen
AFTER DELETE ON assessment_rollback_fence
BEGIN
  DELETE FROM submission_skill_scan WHERE id=1;
END;
