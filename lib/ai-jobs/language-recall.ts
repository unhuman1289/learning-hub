import type { LanguagePlanContext } from '../contracts/language-plan.ts';
import type { EvidenceDb } from '../evidence/submit.ts';

type Target = NonNullable<LanguagePlanContext['recallTarget']>;

const evidence = `
    SELECT st.skill_id AS skillId,l.language_skill AS lane
    FROM skill_states st JOIN skills k ON k.id=st.skill_id AND k.learner_id=st.learner_id AND k.subject_id=st.subject_id
    JOIN attempts a ON a.learner_id=st.learner_id AND a.subject_id=st.subject_id
    JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id
    JOIN learning_lessons l ON l.id=a.lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id
    JOIN lesson_items i ON i.lesson_id=a.lesson_id AND i.item_id=a.item_id
    WHERE st.learner_id=? AND st.subject_id=? AND k.status='active' AND st.next_review_day<=?
      AND l.language_skill IN (SELECT value FROM json_each(?))
      AND (l.language_skill<>'listen' OR a.stimulus='audio')
      AND a.day<? AND l.completed_at IS NOT NULL AND i.stage NOT IN ('guided','retrieval') AND i.flag IS NULL
      AND a.status='graded' AND a.attempt_no=1 AND a.support='none' AND g.result='correct'
      AND EXISTS(SELECT 1 FROM json_each(a.skill_ids) WHERE value=st.skill_id)
    ORDER BY st.next_review_day,a.day DESC,st.skill_id,l.language_skill LIMIT 1`;

/** A reader lane is eligible only when it has its own previously demonstrated skill. */
export async function dueLanguageRecall(db: EvidenceDb, learner: string, subject: string, day: string, lanes: readonly Target['lane'][]) {
  if (!lanes.length) return null;
  return db.prepare(evidence).bind(learner, subject, day, JSON.stringify(lanes), day).first<Target>();
}

export function guardLanguageRecall(db: EvidenceDb, learner: string, subject: string, day: string, target: Target, jobId: string, token: string) {
  return db.prepare(`INSERT INTO ai_apply_guards(token,valid)
    SELECT ?,coalesce((SELECT skillId FROM (${evidence}))=?,0)
    WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`)
    .bind(token+':recall',learner,subject,day,JSON.stringify([target.lane]),day,target.skillId,jobId,token);
}
