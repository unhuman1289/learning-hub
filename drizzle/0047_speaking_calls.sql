CREATE TABLE speaking_calls (
  id TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL REFERENCES user(id),
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  assignment_id TEXT REFERENCES language_assignments(id),
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  scenario TEXT NOT NULL CHECK(json_valid(scenario)),
  consent_version INTEGER NOT NULL,
  learning_day TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL CHECK(deadline_at=started_at+300000),
  transport_trace_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('open','closed','uncertain')),
  UNIQUE(learner_id,request_id)
);

CREATE UNIQUE INDEX speaking_calls_one_open
  ON speaking_calls(learner_id) WHERE status IN ('open','uncertain');
CREATE INDEX speaking_calls_daily_quota ON speaking_calls(learning_day,learner_id);

CREATE TABLE speaking_history (
  id TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL,
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  assignment_id TEXT REFERENCES language_assignments(id),
  locale TEXT NOT NULL CHECK(locale IN ('de-DE','zh-CN')),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
  level TEXT NOT NULL CHECK(level IN ('independent','assisted','insufficient')),
  feedback TEXT NOT NULL CHECK(length(feedback) BETWEEN 1 AND 500),
  finished_at TEXT NOT NULL,
  completed_assignment INTEGER NOT NULL CHECK(completed_assignment IN (0,1))
);

CREATE INDEX speaking_history_owner ON speaking_history(learner_id,subject_id,finished_at DESC);
