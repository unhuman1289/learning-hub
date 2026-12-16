-- Derived internal receipt. Never copied to notebook goals or exported.
-- Retain at most the latest reviewed week per exact notebook.
CREATE TABLE shared_profile_weekly_progress (
  subject_id TEXT PRIMARY KEY REFERENCES subjects(id) ON DELETE CASCADE,
  learner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  week_from TEXT NOT NULL CHECK(date(week_from) IS NOT NULL AND date(week_from)=week_from),
  week_through TEXT NOT NULL CHECK(date(week_through) IS NOT NULL AND date(week_through)=week_through AND julianday(week_through)-julianday(week_from)=6),
  subject_revision INTEGER NOT NULL CHECK(subject_revision>=0),
  checked_at TEXT NOT NULL CHECK(julianday(checked_at) IS NOT NULL),
  attempts INTEGER,
  study_days INTEGER,
  correct INTEGER,
  partial INTEGER,
  incorrect INTEGER,
  CHECK((attempts IS NULL AND study_days IS NULL AND correct IS NULL AND partial IS NULL AND incorrect IS NULL)
    OR (attempts IS NOT NULL AND study_days IS NOT NULL AND correct IS NOT NULL AND partial IS NOT NULL AND incorrect IS NOT NULL
      AND attempts>=6 AND study_days BETWEEN 2 AND 7 AND study_days<=attempts AND correct>=0 AND partial>=0 AND incorrect>=0
      AND attempts=correct+partial+incorrect))
);
CREATE INDEX shared_profile_weekly_progress_learner ON shared_profile_weekly_progress(learner_id,subject_id);
