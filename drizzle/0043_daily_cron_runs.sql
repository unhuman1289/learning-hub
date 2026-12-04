CREATE TABLE daily_cron_runs (
  learning_day TEXT PRIMARY KEY NOT NULL,
  scheduled_at TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','pending','no_work','verified','failed')),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='array'),
  outcome TEXT CHECK(outcome IS NULL OR (json_valid(outcome) AND json_type(outcome)='object')),
  finished_at TEXT
);
