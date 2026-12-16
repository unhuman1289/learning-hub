-- The private free-text document is canonical once present; old goal is a
-- compatible authoring-only projection, never the source of a private weekly score.
ALTER TABLE subjects ADD COLUMN profile_text TEXT CHECK(profile_text IS NULL OR length(profile_text)<=2000);
ALTER TABLE subjects ADD COLUMN profile_private_layout INTEGER NOT NULL DEFAULT 0 CHECK(profile_private_layout IN (0,1));
ALTER TABLE subjects ADD COLUMN profile_auto_assessment TEXT;
ALTER TABLE subjects ADD COLUMN profile_review_week TEXT;

-- An old authoring/edit route cannot replace the projection out of step with
-- the private document. Fresh legacy rows still behave as before.
CREATE TRIGGER notebook_keep_canonical_profile_on_legacy_goal_write
BEFORE UPDATE OF goal ON subjects
WHEN OLD.profile_text IS NOT NULL AND NEW.profile_text IS OLD.profile_text
  AND NEW.goal IS NOT OLD.goal
BEGIN
  SELECT RAISE(ABORT,'Notebook profile needs the current edit route');
END;

CREATE INDEX notebook_profile_review_scan ON subjects(profile_review_week,id);

-- Empty, fail-closed admission. Enable only after the redacting Worker has
-- fully replaced all old readers and there is a compatible fallback build.
CREATE TABLE notebook_profile_storage_gate(
  id INTEGER PRIMARY KEY CHECK(id=1),
  enabled INTEGER NOT NULL CHECK(enabled IN(0,1))
);
