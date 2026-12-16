-- Owner-authored notebook text is never loaded into authoring jobs, lesson payloads or shelf reads.
CREATE TABLE notebook_memory (
  subject_id TEXT PRIMARY KEY NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (length(body) <= 4000),
  revision INTEGER NOT NULL CHECK (revision >= 1)
);
