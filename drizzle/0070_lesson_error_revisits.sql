CREATE TABLE lesson_error_revisits (
  learner_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  learning_day TEXT NOT NULL,
  pattern_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  lesson_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  PRIMARY KEY (learner_id, subject_id, learning_day),
  UNIQUE (lesson_id, item_id),
  FOREIGN KEY (lesson_id, item_id) REFERENCES lesson_items(lesson_id, item_id) ON DELETE CASCADE
);

CREATE INDEX lesson_error_revisits_cooldown
  ON lesson_error_revisits(learner_id, subject_id, pattern_id, learning_day);
