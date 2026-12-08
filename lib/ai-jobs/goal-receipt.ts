import type { EvidenceDb } from '../evidence/submit.ts';

// Aliases j and l identify the saved job and its claimed lesson. A transport
// acknowledgement alone does not count towards the nightly journal.
export const goalDeliverySavedSql = `EXISTS(SELECT 1 FROM goal_assignments a
  WHERE a.job_id=j.id AND a.lesson_id=l.id AND a.learner_id=l.user_id AND a.subject_id=l.subject_id
    AND a.metadata_hash=json_extract(j.outcome,'$.goalAssignment.delivery.metadataHash')
    AND l.id=json_extract(j.outcome,'$.goalAssignment.delivery.lessonId')
    AND json_extract(j.outcome,'$.goalAssignment.protocol')=1
    AND (SELECT json_group_array(item_id) FROM (SELECT i.item_id FROM lesson_items i
      WHERE i.lesson_id=l.id AND i.learner_id=l.user_id AND i.subject_id=l.subject_id AND i.origin='plan' ORDER BY i.rowid))
      =json_extract(j.outcome,'$.goalAssignment.delivery.itemIds')
    AND NOT EXISTS(SELECT 1 FROM lesson_items i WHERE i.lesson_id=l.id AND i.stimulus='audio' AND
      (NOT EXISTS(SELECT 1 FROM audio_assets f WHERE f.hash=i.audio_hash_f)
        OR NOT EXISTS(SELECT 1 FROM audio_assets m WHERE m.hash=i.audio_hash_m))))`;

export async function readGoalDailyPlan(db: EvidenceDb, learner: string, subject: string, day: string) {
  const row = await db.prepare(`SELECT j.id,CASE WHEN EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=j.id)
    THEN 'prepared' ELSE j.status END AS status,(SELECT l.id FROM learning_lessons l
      WHERE l.origin_job_id=j.id AND l.user_id=j.learner_id AND l.subject_id=j.subject_id AND l.assigned_date=j.learning_day
        AND l.slot='primary' AND j.status='succeeded' AND ${goalDeliverySavedSql}) AS lesson_id
    FROM ai_jobs j WHERE j.learner_id=? AND j.subject_id=? AND j.learning_day=? AND j.assignment_protocol=1
      AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled' ORDER BY j.created_at DESC,j.id DESC LIMIT 1`)
    .bind(learner,subject,day).first<{id:string;status:string;lesson_id:string|null}>();
  if (!row) return null;
  return {id:row.id,status:row.status==='succeeded' && !row.lesson_id ? 'failed' : row.status,learningDay:day,
    lessonIds:row.lesson_id ? [row.lesson_id] : []};
}
