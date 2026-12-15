import { transferWitnessVersion } from '../ai-jobs/transfer-witness.ts';

// The receipt and the lesson are committed together. A sibling tutor turn
// sees the whole lesson, so the tutor waits until feedback may show the answer.
export const pendingRevisitItem = `SELECT r.item_id FROM lesson_error_revisits r
  JOIN lesson_items item ON item.lesson_id=r.lesson_id AND item.item_id=r.item_id
    AND item.learner_id=r.learner_id AND item.subject_id=r.subject_id AND item.prompt_hash=r.prompt_hash
  LEFT JOIN ai_jobs j ON j.id=r.job_id AND j.id=l.origin_job_id AND j.learner_id=r.learner_id
    AND j.subject_id=r.subject_id AND json_valid(j.outcome)
  WHERE r.lesson_id=l.id AND r.learner_id=l.user_id AND r.subject_id=l.subject_id
    AND item.flag IS NOT 'item_void'
    AND NOT EXISTS (
      SELECT 1 FROM attempts a JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id
      WHERE a.lesson_id=r.lesson_id AND a.item_id=r.item_id AND a.learner_id=r.learner_id AND a.subject_id=r.subject_id
        AND (json_extract(j.outcome,'$.errorRevisit.witnessVersion') IS NOT '${transferWitnessVersion}'
          OR (g.grader='auto' AND g.result IN ('correct','partial','incorrect') AND g.correction<>''))
    )`;
