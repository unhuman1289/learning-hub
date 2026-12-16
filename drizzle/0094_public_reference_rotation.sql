-- Notebook-local rotation only. Historical lessons and the shared edition pointers
-- are deliberately not modified. Reusing the same notebook/week is impossible.
CREATE TABLE notebook_public_source_pools (
  subject_id TEXT PRIMARY KEY NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  learner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  topic_key TEXT NOT NULL,
  editions TEXT NOT NULL CHECK(json_valid(editions) AND json_type(editions)='array' AND json_array_length(editions) BETWEEN 1 AND 8),
  updated_at TEXT NOT NULL
);
CREATE TABLE notebook_public_source_rotations (
  subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  learner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  week TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  previous_edition TEXT NOT NULL,
  next_edition TEXT NOT NULL,
  active_count INTEGER NOT NULL CHECK(active_count BETWEEN 1 AND 8),
  completed_count INTEGER NOT NULL CHECK(completed_count BETWEEN 0 AND active_count),
  receipt_token TEXT NOT NULL UNIQUE,
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(subject_id,week),
  CHECK(completed_count*2>active_count)
);


-- Only server-side validated, immutable source exercise provenance qualifies.
-- Existing model payloads and catalogue-only citations cannot backfill this.
CREATE TABLE notebook_reference_exercise_provenance (
  lesson_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  learner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  edition_id TEXT NOT NULL,
  note_id TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  PRIMARY KEY(lesson_id,item_id),
  FOREIGN KEY(lesson_id,item_id) REFERENCES lesson_items(lesson_id,item_id) ON DELETE CASCADE,
  CHECK(substr(note_id,1,length(edition_id)+17)='reviewed-public:'||edition_id||':')
);
CREATE TRIGGER notebook_reference_provenance_scope BEFORE INSERT ON notebook_reference_exercise_provenance
WHEN NOT EXISTS(SELECT 1 FROM lesson_items i JOIN goal_assignments g ON g.lesson_id=i.lesson_id
  WHERE i.lesson_id=NEW.lesson_id AND i.item_id=NEW.item_id AND i.learner_id=NEW.learner_id
    AND i.subject_id=NEW.subject_id AND i.prompt_hash=NEW.prompt_hash AND i.origin='plan'
    AND g.learner_id=NEW.learner_id AND g.subject_id=NEW.subject_id
    AND json_array_length(g.metadata,'$.sourceIds')=1
    AND json_extract(g.metadata,'$.sourceIds[0]')='reviewed-public:'||NEW.edition_id)
BEGIN SELECT RAISE(ABORT,'Reference exercise provenance does not match the saved assignment'); END;
CREATE TRIGGER notebook_reference_provenance_immutable BEFORE UPDATE ON notebook_reference_exercise_provenance
BEGIN SELECT RAISE(ABORT,'Reference exercise provenance is immutable'); END;
