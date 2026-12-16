// Use the original auto/AI grade on first attempts made without help.
// Old attempts defaulted to 'none'. For Profile only, omit plausible exposure
// when an unclassified reply was recorded before that item's first submission.
// If either timestamp is unusable, exclude a saved reply only with positive
// delivery evidence. A valid equal or later reply still leaves the grade intact.
// Version the assessment so old guidance and its receipts cannot be reused.
export const independentBriefAttemptRowsSql = `FROM attempts a
  JOIN submissions sub ON sub.id=a.submission_id AND sub.learner_id=a.learner_id AND sub.lesson_id=a.lesson_id
  JOIN lesson_items i ON i.lesson_id=a.lesson_id AND i.item_id=a.item_id AND i.learner_id=a.learner_id
    AND i.subject_id=a.subject_id AND i.flag IS NOT 'item_void'
  JOIN grades g ON g.id=(SELECT original.id FROM grades original WHERE original.attempt_id=a.id
    AND original.grader IN ('auto','ai') ORDER BY original.created_at,original.rowid LIMIT 1)
  LEFT JOIN tutor_turns t ON (t.lesson_id,t.learner_id,t.item_id)=(a.lesson_id,a.learner_id,a.item_id)
    AND (t.status='answered' AND t.answer IS NOT NULL AND t.evidence IS NULL)
    AND (coalesce(t.after_attempt_id,'')='' AND
      coalesce(julianday(t.answered_at)<julianday(sub.created_at), t.help_delivered=1))
  WHERE a.learner_id=s.learner_id AND a.subject_id=s.id AND a.status='graded' AND g.result<>'ungradable'
    AND (a.attempt_no=1 AND a.support='none' AND a.tutor_evidence='none' AND t.id IS NULL)`;

export const independentBriefAssessmentSql = `SELECT json_array('independent-v3', count(*), coalesce(sum(g.score),0)) ${independentBriefAttemptRowsSql}`;
