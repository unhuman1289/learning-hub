-- Default roles are not age/consent evidence. This explicit owner approval is
-- purpose-limited; no existing profile is automatically approved.
CREATE TABLE reviewed_public_source_grants (
  learner_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  approved INTEGER NOT NULL CHECK(approved IN (0,1)),
  acted_by TEXT NOT NULL,
  acted_at TEXT NOT NULL
);
CREATE TABLE reviewed_public_source_control (
  id INTEGER PRIMARY KEY CHECK(id=1),
  paused INTEGER NOT NULL CHECK(paused IN (0,1)),
  acted_by TEXT NOT NULL,
  acted_at TEXT NOT NULL
);
CREATE VIEW reviewed_public_source_subjects AS
  SELECT subject.id,subject.learner_id FROM subjects subject
  JOIN user u ON u.id=subject.learner_id JOIN learner_settings cfg ON cfg.user_id=subject.learner_id
  JOIN reviewed_public_source_grants grant_row ON grant_row.learner_id=subject.learner_id AND grant_row.approved=1
  WHERE subject.source_scope IS NOT 'notebook' AND subject.source_scope_review_pending=0
    AND subject.status='active' AND subject.sensitivity='normal' AND subject.system_kind IS NOT 'explore'
    AND u.status='active' AND u.role IS NOT 'child' AND u.role IS NOT 'guardian' AND cfg.role='adult'
    AND NOT EXISTS(SELECT 1 FROM reviewed_public_source_control WHERE id=1 AND paused=1)
    AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=subject.learner_id);
