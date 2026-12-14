CREATE TABLE notebook_learn_profiles (
  subject_id TEXT PRIMARY KEY NOT NULL REFERENCES subjects(id),
  opt_in INTEGER NOT NULL CHECK (opt_in IN (0,1)),
  weekly INTEGER NOT NULL CHECK (weekly IN (0,1) AND weekly<=opt_in),
  epoch TEXT NOT NULL,
  consent_token TEXT NOT NULL
);

CREATE TABLE notebook_learn_guidance (
  subject_id TEXT NOT NULL REFERENCES notebook_learn_profiles(subject_id),
  subject_revision INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  consent_token TEXT NOT NULL,
  step_id TEXT NOT NULL REFERENCES roadmap_steps(id),
  step_revision INTEGER NOT NULL,
  assessment TEXT NOT NULL,
  practice TEXT NOT NULL,
  week TEXT,
  reviewed_at TEXT NOT NULL,
  PRIMARY KEY (subject_id, subject_revision),
  UNIQUE (subject_id, week)
);

CREATE TABLE notebook_learn_epochs (
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  epoch TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  PRIMARY KEY (subject_id, epoch),
  UNIQUE (subject_id, generation)
);
