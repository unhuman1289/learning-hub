-- Weekly internal Knowledge maintenance. Additive only: no existing table,
-- view or trigger changes, so a previous Worker keeps reading as before.

-- The edition of each reviewed public reference family that the lookup and the
-- job guards select. A pointer to one exact revision of the catalog in
-- lib/knowledge/public-bundles.ts, never a copy of its text: a reader accepts
-- the row only when every typed field equals its own catalog entry. A family
-- with no row uses its built-in (first) catalog revision.
CREATE TABLE public_reference_editions (
  family TEXT PRIMARY KEY NOT NULL CHECK(length(family) BETWEEN 1 AND 80 AND family NOT GLOB '*[^a-z0-9-]*'),
  edition_id TEXT NOT NULL CHECK(edition_id=family||'-r'||revision),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9999),
  topic_key TEXT NOT NULL CHECK(length(topic_key) BETWEEN 1 AND 64 AND topic_key NOT GLOB '*[^a-z0-9-]*'),
  source_url TEXT NOT NULL CHECK(source_url LIKE 'https://%' AND length(source_url)<=500),
  retrieved_at TEXT NOT NULL CHECK(length(retrieved_at) BETWEEN 20 AND 30),
  version_label TEXT NOT NULL CHECK(length(version_label) BETWEEN 1 AND 120),
  -- The edition served before this one (the built-in one when never adopted).
  previous_edition_id TEXT,
  adopted_week TEXT NOT NULL CHECK(adopted_week GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  adopted_at TEXT NOT NULL
);

-- One receipt per Berlin Sunday. Separate measures (scanned, matched, editions
-- changed, saved-lesson citations); none implies another. No titles, goals,
-- answers, names, profile ids or custom topic text are stored here.
CREATE TABLE knowledge_weekly_runs (
  week TEXT PRIMARY KEY NOT NULL CHECK(week GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','partial','verified','failed')),
  attempts INTEGER NOT NULL CHECK(attempts>=1),
  lease TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT NOT NULL,
  receipt TEXT CHECK(receipt IS NULL OR (json_valid(receipt) AND json_type(receipt)='object')),
  error TEXT CHECK(error IS NULL OR length(error)<=300),
  finished_at TEXT
);
