import type { LanguagePlanContext } from '../contracts/language-plan.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { storedWritingEvidenceSql } from './goal-language-evidence.ts';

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
      AND a.status='graded' AND a.attempt_no=1 AND a.support='none' AND a.tutor_evidence='none' AND g.result='correct'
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

const goalRecallEvidence = `WITH candidates AS (
  SELECT st.skill_id AS skillId,st.next_review_day AS due,a.day,
    coalesce(l.language_skill,json_extract(mapping.value,'$.modality')) AS lane
  FROM skill_states st JOIN skills k ON k.id=st.skill_id AND k.learner_id=st.learner_id AND k.subject_id=st.subject_id
  JOIN attempts a ON a.learner_id=st.learner_id AND a.subject_id=st.subject_id
  JOIN submissions sub ON sub.id=a.submission_id AND sub.lesson_id=a.lesson_id AND sub.learner_id=a.learner_id
  JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id AND g.superseded_by IS NULL
  JOIN learning_lessons l ON l.id=a.lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id
  JOIN lesson_items item ON item.lesson_id=l.id AND item.item_id=a.item_id AND item.flag IS NULL
  LEFT JOIN goal_assignments assignment ON assignment.lesson_id=l.id AND assignment.learner_id=l.user_id
    AND assignment.subject_id=l.subject_id AND assignment.job_id=l.origin_job_id
  LEFT JOIN json_each(assignment.metadata,'$.steps') step
  LEFT JOIN json_each(step.value,'$.items') mapping ON json_extract(mapping.value,'$.id')=item.item_id
    AND json_extract(mapping.value,'$.skill')=st.skill_id
    AND json_extract(mapping.value,'$.competency')=json_extract(mapping.value,'$.modality')
  WHERE st.learner_id=? AND st.subject_id=? AND k.status='active' AND st.next_review_day<=?
    AND st.skill_id IN (SELECT value FROM json_each(?))
    AND a.day<? AND l.completed_at IS NOT NULL AND sub.status='graded' AND item.stage NOT IN ('guided','retrieval')
    AND a.status='graded' AND a.attempt_no=1 AND a.support='none' AND a.tutor_evidence='none' AND g.result='correct'
    AND st.skill_id IN (SELECT value FROM json_each(a.skill_ids))
    AND (coalesce(l.language_skill,json_extract(mapping.value,'$.modality'))<>'listen' OR (item.stimulus='audio' AND a.stimulus='audio'))
    AND (l.language_skill IS NOT NULL OR json_extract(mapping.value,'$.modality')<>'write' OR ${storedWritingEvidenceSql})
) SELECT skillId,lane FROM candidates WHERE lane IN (SELECT value FROM json_each(?))
  ORDER BY due,day DESC,skillId,lane LIMIT 1`;

export async function dueGoalRecall(db: EvidenceDb, learner: string, subject: string, day: string,
  targets: readonly string[], lanes: readonly ('write'|'listen')[]) {
  if (!targets.length || !lanes.length) return null;
  return db.prepare(goalRecallEvidence).bind(learner,subject,day,JSON.stringify(targets),day,JSON.stringify(lanes))
    .first<{skillId:string;lane:'write'|'listen'}>();
}

export function guardGoalRecall(db: EvidenceDb, learner: string, subject: string, day: string, target: Target, jobId: string, token: string) {
  return db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,EXISTS(${goalRecallEvidence})
    WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`)
    .bind(token+':goal-recall',learner,subject,day,JSON.stringify([target.skillId]),day,JSON.stringify([target.lane]),jobId,token);
}
