import type { EvidenceDb } from '../evidence/submit.ts';
const goalTimeoutSuffix = ':goal-timeout:r1';

const goalTimeoutChildSql = (job: string) => `(${job}.assignment_protocol=1 AND ${job}.kind='plan'
  AND ${job}.purpose='daily' AND ${job}.trigger='scheduled'
  AND ${job}.dedupe_key LIKE '%${goalTimeoutSuffix}')`;

const goalTimeoutParentMatchSql = (job: string, parent = 'j') => `${job}.ref_id IS (${goalPriorBasisSql(parent)})
  AND ${job}.dedupe_key=${parent}.dedupe_key||'${goalTimeoutSuffix}' AND ${job}.learner_id=${parent}.learner_id
  AND ${job}.subject_id=${parent}.subject_id AND ${job}.learning_day=${parent}.learning_day`;

// Prewarm records its submitted lesson explicitly. Midnight captured the previous primary.
const goalPriorBasisSql = (job: string) =>
  `coalesce(${job}.ref_id,json_extract(${job}.context_snapshot,'$.subjects[0].slot.openPrimaryLessonId'))`;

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
    AND (SELECT count(*) FROM lesson_items i WHERE i.lesson_id=l.id AND i.stimulus='audio')
      =coalesce(json_array_length(j.outcome,'$.goalAssignment.delivery.audioRefs'),0)
    AND NOT EXISTS(SELECT 1 FROM json_each(j.outcome,'$.goalAssignment.delivery.audioRefs') asset WHERE NOT EXISTS(
      SELECT 1 FROM lesson_items i JOIN audio_assets f ON f.hash=i.audio_hash_f JOIN audio_assets m ON m.hash=i.audio_hash_m
      WHERE i.lesson_id=l.id AND i.stimulus='audio' AND i.item_id=json_extract(asset.value,'$[0]')
        AND f.hash=json_extract(asset.value,'$[1]') AND m.hash=json_extract(asset.value,'$[2]'))))`;

export const goalDeliveryAudioVerifiedSql = `NOT EXISTS(
  SELECT 1 FROM json_each(j.outcome,'$.goalAssignment.delivery.audioRefs') asset
  WHERE json_extract(asset.value,'$[1]') NOT IN (SELECT value FROM verified_audio)
     OR json_extract(asset.value,'$[2]') NOT IN (SELECT value FROM verified_audio))`;

export async function readGoalDailyPlan(db: EvidenceDb, learner: string, subject: string, day: string) {
  const row = await db.prepare(`SELECT j.id,CASE WHEN ${goalTimeoutChildSql('j')} THEN (
      SELECT p.id FROM ai_jobs p WHERE ${goalTimeoutParentMatchSql('j','p')}
        AND p.kind='plan' AND p.purpose='daily' AND p.trigger='scheduled' AND p.assignment_protocol=1
    ) END AS replaces,CASE WHEN EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=j.id)
    THEN 'prepared' ELSE j.status END AS status,(SELECT l.id FROM learning_lessons l
      WHERE l.origin_job_id=j.id AND l.user_id=j.learner_id AND l.subject_id=j.subject_id AND l.assigned_date=j.learning_day
        AND l.slot='primary' AND j.status='succeeded' AND ${goalDeliverySavedSql}
        AND (NOT ${goalTimeoutChildSql('j')} OR EXISTS(SELECT 1 FROM json_each(j.outcome,'$.subjects') target
          WHERE json_extract(target.value,'$.subjectId')=j.subject_id AND json_extract(target.value,'$.status')='applied'
            AND json_extract(target.value,'$.lessonIds')=json_array(l.id)))) AS lesson_id
    FROM ai_jobs j WHERE j.learner_id=? AND j.subject_id=? AND j.learning_day=? AND j.assignment_protocol=1
      AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled' ORDER BY (j.dedupe_key LIKE '%:r1') DESC,j.created_at DESC,j.id DESC LIMIT 1`)
    .bind(learner,subject,day).first<{id:string;status:string;lesson_id:string|null;replaces:string|null}>();
  if (!row) return null;
  return {id:row.id,status:row.status==='succeeded' && !row.lesson_id ? 'failed' : row.status,learningDay:day,
    lessonIds:row.lesson_id ? [row.lesson_id] : [],
    ...(row.replaces ? {replaces:row.replaces} : {})};
}
