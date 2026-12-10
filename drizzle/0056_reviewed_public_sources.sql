CREATE VIEW reviewed_public_source_subjects AS
  SELECT subject.id,subject.learner_id FROM subjects subject
  JOIN user u ON u.id=subject.learner_id JOIN learner_settings cfg ON cfg.user_id=subject.learner_id
  WHERE subject.source_scope IS NOT 'notebook' AND subject.source_scope_review_pending=0
    AND subject.status='active' AND subject.sensitivity='normal' AND subject.system_kind IS NOT 'explore'
    AND u.status='active' AND cfg.role='adult'
    AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=subject.learner_id);
