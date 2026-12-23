import type { EvidenceDb } from '../evidence/submit.ts';
import { goalTimeoutBookSql, goalTimeoutAdmission, goalTimeoutDiagnostic, goalPreSendDiagnostic, goalTimeoutChildSql, goalTimeoutParentMatchSql } from './goal-timeout.ts';

// A scheduled knowledge Goal has exactly one target. A cron baseline may
// be absent for an on-demand opening, but must never count as a new lesson.
const knowledgeAssignedSql = `(j.purpose IS NOT 'daily' OR j.trigger IS NOT 'scheduled'
  OR NOT EXISTS(SELECT 1 FROM subjects s WHERE s.id=l.subject_id AND ${goalTimeoutBookSql})
  OR ((j.subject_id=l.subject_id AND j.learner_id=l.user_id AND j.learning_day=l.assigned_date
    AND l.origin_job_id=j.id AND l.slot='primary'
    AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=l.subject_id AND s.learner_id=l.user_id))
    AND (json_array_length(j.outcome,'$.subjects')=1
    AND json_extract(j.outcome,'$.subjects[0].subjectId')=l.subject_id
    AND json_extract(j.outcome,'$.subjects[0].status')='applied'
    AND json_type(j.outcome,'$.subjects[0].lessonIds')='array'
    AND json_type(j.outcome,'$.goalAssignment.delivery.itemIds')='array'
    AND json_type(j.outcome,'$.goalAssignment.delivery.audioRefs')='array'
    AND json_extract(j.outcome,'$.subjects[0].lessonIds')=json_array(l.id))
    AND (l.id IS NOT j.ref_id
    AND l.id IS NOT json_extract(j.context_snapshot,'$.subjects[0].slot.openPrimaryLessonId'))
    AND NOT EXISTS(SELECT 1 FROM daily_cron_runs r, json_each(r.snapshot) baseline
      WHERE r.learning_day=j.learning_day
        AND (j.finished_at IS NULL OR r.captured_at<=j.finished_at)
        AND json_extract(baseline.value,'$.learnerId')=l.user_id
        AND json_extract(baseline.value,'$.subjectId')=l.subject_id
        AND json_extract(baseline.value,'$.previousPrimaryId')=l.id)))`;

// Aliases j and l identify the saved job and its claimed lesson. A transport
// acknowledgement alone does not count towards the nightly journal. Keep the
// conjunct groups shallow: the journal and alerts embed this expression in D1.
export const goalDeliverySavedSql = `EXISTS(SELECT 1 FROM goal_assignments a
  WHERE (a.job_id=j.id AND a.lesson_id=l.id AND a.learner_id=l.user_id AND a.subject_id=l.subject_id
    AND a.metadata_hash=json_extract(j.outcome,'$.goalAssignment.delivery.metadataHash')
    AND l.id=json_extract(j.outcome,'$.goalAssignment.delivery.lessonId')
    AND json_extract(j.outcome,'$.goalAssignment.protocol')=1
    AND (SELECT json_group_array(item_id) FROM (SELECT i.item_id FROM lesson_items i
      WHERE i.lesson_id=l.id AND i.learner_id=l.user_id AND i.subject_id=l.subject_id AND i.origin='plan' ORDER BY i.rowid))
      =json_extract(j.outcome,'$.goalAssignment.delivery.itemIds'))
    AND ((SELECT count(*) FROM lesson_items i WHERE i.lesson_id=l.id AND i.stimulus='audio')
      =coalesce(json_array_length(j.outcome,'$.goalAssignment.delivery.audioRefs'),0)
    AND NOT EXISTS(SELECT 1 FROM json_each(j.outcome,'$.goalAssignment.delivery.audioRefs') asset WHERE NOT EXISTS(
      SELECT 1 FROM lesson_items i JOIN audio_assets f ON f.hash=i.audio_hash_f JOIN audio_assets m ON m.hash=i.audio_hash_m
      WHERE i.lesson_id=l.id AND i.stimulus='audio' AND i.item_id=json_extract(asset.value,'$[0]')
        AND f.hash=json_extract(asset.value,'$[1]') AND m.hash=json_extract(asset.value,'$[2]'))))
    AND ${knowledgeAssignedSql})`;

export const goalDeliveryAudioVerifiedSql = `NOT EXISTS(
  SELECT 1 FROM json_each(j.outcome,'$.goalAssignment.delivery.audioRefs') asset
  WHERE json_extract(asset.value,'$[1]') NOT IN (SELECT value FROM verified_audio)
     OR json_extract(asset.value,'$[2]') NOT IN (SELECT value FROM verified_audio))`;

export async function readGoalDailyPlan(db: EvidenceDb, learner: string, subject: string, day: string,
  ownerBindings?: Parameters<typeof goalTimeoutAdmission>[0]) {
  // Keep the selected job and delivered lesson in one snapshot, but do not
  // nest the entire delivery predicate under the job SELECT. D1 limits the
  // depth of a SQL expression tree even when local SQLite accepts it.
  const row = await db.prepare(`WITH latest AS MATERIALIZED (
      SELECT j.* FROM ai_jobs j
      WHERE j.learner_id=? AND j.subject_id=? AND j.learning_day=? AND j.assignment_protocol=1
        AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled'
      ORDER BY (j.dedupe_key LIKE '%:r1') DESC,j.created_at DESC,j.id DESC LIMIT 1
    ), delivered AS MATERIALIZED (
      SELECT l.id FROM latest j JOIN learning_lessons l
        ON l.origin_job_id=j.id AND l.user_id=j.learner_id AND l.subject_id=j.subject_id
          AND l.assigned_date=j.learning_day AND l.slot='primary'
      WHERE j.status='succeeded' AND ${goalDeliverySavedSql}
        AND (NOT ${goalTimeoutChildSql('j')} OR EXISTS(SELECT 1 FROM json_each(j.outcome,'$.subjects') target
          WHERE json_extract(target.value,'$.subjectId')=j.subject_id AND json_extract(target.value,'$.status')='applied'
            AND json_extract(target.value,'$.lessonIds')=json_array(l.id)))
      LIMIT 1
    )
    SELECT j.id,j.error,CASE WHEN ${goalTimeoutChildSql('j')} THEN (
      SELECT p.id FROM ai_jobs p WHERE ${goalTimeoutParentMatchSql('j','p')}
        AND p.kind='plan' AND p.purpose='daily' AND p.trigger='scheduled' AND p.assignment_protocol=1
    ) END AS replaces,CASE WHEN EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=j.id)
      THEN 'prepared' ELSE j.status END AS status,delivered.id AS lesson_id
    FROM latest j LEFT JOIN delivered ON true`)
    .bind(learner,subject,day).first<{id:string;status:string;lesson_id:string|null;error:string|null;replaces:string|null}>();
  if (!row) return null;
  const retry = ownerBindings && row.status==='failed' && (row.error===goalTimeoutDiagnostic || row.error===goalPreSendDiagnostic) && !row.replaces
    ? goalTimeoutAdmission(ownerBindings,day,learner,subject,row.id) : null;
  const retryable = retry && await db.prepare(retry.sql).bind(...retry.bindings).first();
  return {id:row.id,status:row.status==='succeeded' && !row.lesson_id ? 'failed' : row.status,learningDay:day,
    lessonIds:row.lesson_id ? [row.lesson_id] : [],
    ...(retryable ? {retryableTimeout:true} : {}),
    ...(!retryable && row.status==='failed' ? {retryUnavailable:true} : {}),...(row.replaces ? {replaces:row.replaces} : {})};
}
