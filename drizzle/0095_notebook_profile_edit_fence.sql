ALTER TABLE subjects ADD COLUMN profile_edited INTEGER NOT NULL DEFAULT 0 CHECK(profile_edited IN (0,1));

-- A pre-upgrade unfinished notebook with any revision history may already have
-- been edited back to its original wording. Conservatively keep its text.
UPDATE subjects SET profile_edited=1 WHERE revision>0 AND status IN ('setup','paused');

-- Old app instances also PATCH subjects.goal. A same-transaction opening
-- completion transitions setup → active, so it is not a manual edit.
CREATE TRIGGER notebook_profile_edited_before_opening
AFTER UPDATE OF goal ON subjects
WHEN OLD.status IN ('setup','paused') AND NEW.status IN ('setup','paused')
  AND NEW.goal IS NOT OLD.goal AND NEW.profile_edited=0
BEGIN
  UPDATE subjects SET profile_edited=1 WHERE id=NEW.id;
END;

-- A previous worker may still finish a protocol-1 or protocol-2 opening
-- during rollout. It can activate/save its already valid lesson, but its
-- unversioned setup rewrite may not replace a profile someone has edited.
CREATE TRIGGER notebook_profile_preserve_old_opening_writer
AFTER UPDATE OF goal,status ON subjects
WHEN OLD.status='setup' AND NEW.status='active' AND OLD.profile_edited=1
  AND NEW.revision=OLD.revision AND NEW.goal IS NOT OLD.goal
BEGIN
  UPDATE subjects SET goal=OLD.goal WHERE id=NEW.id;
END;
