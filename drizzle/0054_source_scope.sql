ALTER TABLE subjects ADD COLUMN source_scope TEXT CHECK (source_scope IN ('notebook', 'supplemental'));
ALTER TABLE subjects ADD COLUMN source_scope_review_pending INTEGER NOT NULL DEFAULT 0 CHECK (source_scope_review_pending IN (0, 1));
-- Review only existing notebooks with text that could have carried source intent.
-- The same multilingual detector used by the forms writes positive choices on first access.
UPDATE subjects SET source_scope_review_pending=1
WHERE system_kind IS NOT 'explore'
  AND (length(trim(coalesce(opening_brief,'')))>0 OR length(trim(goal))>0 OR length(trim(instructions))>0);

CREATE INDEX knowledge_links_by_subject ON knowledge_links(subject_id,note_id) WHERE subject_id IS NOT NULL;
