// Original auto/AI score on each graded attempt. Skip disputed or void work
// and ungradable originals, and never read answers, feedback or replacement scores.
export const originalBriefAssessmentSql = `SELECT json_array(count(*), coalesce(sum(g.score),0)) FROM attempts a
  JOIN lesson_items i ON i.lesson_id=a.lesson_id AND i.item_id=a.item_id AND i.learner_id=a.learner_id
    AND i.subject_id=a.subject_id AND i.flag IS NOT 'item_void'
  JOIN grades g ON g.id=(SELECT original.id FROM grades original WHERE original.attempt_id=a.id
    AND original.grader IN ('auto','ai') ORDER BY original.created_at,original.rowid LIMIT 1)
  WHERE a.learner_id=s.learner_id AND a.subject_id=s.id AND a.status='graded' AND g.result<>'ungradable'`;
