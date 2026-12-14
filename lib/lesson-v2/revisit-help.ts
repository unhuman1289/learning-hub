// The receipt and the lesson are committed together. A sibling tutor turn
// sees the whole lesson, so the tutor waits for the independent item's grade.
export const pendingRevisitItem = `SELECT r.item_id FROM lesson_error_revisits r
  JOIN lesson_items item ON item.lesson_id=r.lesson_id AND item.item_id=r.item_id
    AND item.learner_id=r.learner_id AND item.subject_id=r.subject_id AND item.prompt_hash=r.prompt_hash
  WHERE r.lesson_id=l.id AND r.learner_id=l.user_id AND r.subject_id=l.subject_id
    AND item.flag IS NOT 'item_void'
    AND NOT EXISTS (
      SELECT 1 FROM attempts a JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id
      WHERE a.lesson_id=r.lesson_id AND a.item_id=r.item_id AND a.learner_id=r.learner_id AND a.subject_id=r.subject_id
    )`;
