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

-- Keep the existing atomic version switch, with a pre-switch fence for old
-- and new Workers alike. Snapshot imports only insert history, not switch it.
DROP TRIGGER knowledge_switch_active;
CREATE TRIGGER knowledge_switch_active BEFORE UPDATE OF status ON knowledge_versions
WHEN NEW.status='active' AND OLD.status<>'active'
BEGIN
  SELECT RAISE(ABORT,'owner-approval-required-for-reviewed-public-source')
  WHERE OLD.status IN ('superseded','rolled_back') AND EXISTS (
    WITH RECURSIVE lineage(kind,seq) AS (
      SELECT 'target',NEW.seq
      UNION ALL SELECT 'live',seq FROM knowledge_versions WHERE status='active'
      UNION ALL SELECT l.kind,v.parent_seq FROM lineage l JOIN knowledge_versions v ON v.seq=l.seq
        WHERE v.parent_seq IS NOT NULL
    )
    SELECT 1 FROM knowledge_sources s WHERE s.created_by LIKE 'reviewed-public:%'
      AND s.added_seq IN (SELECT seq FROM lineage WHERE kind='target')
      AND NOT EXISTS(SELECT 1 FROM knowledge_changes c JOIN lineage l ON l.seq=c.version_seq AND l.kind='target'
        WHERE c.action IN ('deprecate','update_source') AND c.target_id=s.id)
      AND (s.added_seq NOT IN (SELECT seq FROM lineage WHERE kind='live')
        OR EXISTS(SELECT 1 FROM knowledge_changes c JOIN lineage l ON l.seq=c.version_seq AND l.kind='live'
          WHERE c.action IN ('deprecate','update_source') AND c.target_id=s.id))
  );
  UPDATE knowledge_versions SET status=iif(OLD.status='staged','superseded','rolled_back')
    WHERE status='active' AND seq<>NEW.seq;
END;
