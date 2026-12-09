import type { EvidenceDb } from '../evidence/submit.ts';
import { berlinDay } from '../daily-policy.ts';
import { hasUncheckedLanguageAudio, languageReceiptsCtes, languageAudioProofBindings,
  languageAudioProofCtes, readVerifiedLanguageAudio, type LanguageAudioProof } from './language-receipt.ts';
import { goalDeliveryAudioVerifiedSql, goalDeliverySavedSql } from './goal-receipt.ts';
import { scheduledSubjectPredicate, type QueueBindings } from './queue.ts';

/** Capture the first midnight eligibility snapshot; repeated invocations keep it unchanged. */
export async function beginDailyCron(db: EvidenceDb, bindings: QueueBindings, at: Date) {
  const day=berlinDay(at);
  const eligible=scheduledSubjectPredicate(bindings,day);
  return db.prepare(`INSERT INTO daily_cron_runs(learning_day,scheduled_at,captured_at,status,snapshot)
    SELECT ?,?,?, 'running',coalesce(json_group_array(json_object('subjectId',s.id,'learnerId',s.learner_id,
      'eligible',json(CASE WHEN ${eligible.sql} THEN 'true' ELSE 'false' END),
      'previousPrimaryId',(SELECT l.id FROM learning_lessons l WHERE l.user_id=s.learner_id AND l.subject_id=s.id AND l.slot='primary' ORDER BY l.assigned_date DESC,l.updated DESC,l.id DESC LIMIT 1))),'[]')
    FROM subjects s JOIN user u ON u.id=s.learner_id WHERE s.status='active' AND u.status='active' AND s.system_kind IS NOT 'explore'
    ON CONFLICT(learning_day) DO NOTHING`)
    .bind(day,at.toISOString(),new Date().toISOString(),...eligible.bindings).run();
}

/** Record an unknown baseline before recovery if the midnight snapshot was not captured. */
export async function canRecoverDaily(db: EvidenceDb, scheduledAt: Date, actual: Date) {
  if(berlinDay(actual)!==berlinDay(scheduledAt)) return false;
  await db.prepare(`INSERT INTO daily_cron_runs(learning_day,scheduled_at,captured_at,status,snapshot,outcome)
    VALUES(?,?,?,'failed','[]',json_object('baselineMissing',json('true')))
    ON CONFLICT(learning_day) DO NOTHING`).bind(berlinDay(actual),scheduledAt.toISOString(),actual.toISOString()).run();
  return !!await db.prepare('SELECT 1 FROM daily_cron_runs WHERE learning_day=?').bind(berlinDay(actual)).first();
}

export async function finishDailyCron(db: EvidenceDb, at: Date, failed: boolean) {
  return db.prepare(`UPDATE daily_cron_runs SET status=CASE WHEN ? THEN 'failed' ELSE 'pending' END,finished_at=?
    WHERE learning_day=? AND status IN ('running','pending','failed')`)
    .bind(Number(failed),new Date().toISOString(),berlinDay(at)).run();
}

/** Reconcile all notebooks in one atomic statement against the current saved rows. */
export async function reconcileDailyCron(db: EvidenceDb, at: Date, bucket?:Pick<R2Bucket,'head'>,
  proof?:LanguageAudioProof) {
  const day=berlinDay(at);
  if (proof) return reconcileFromProof(db,day,proof);
  const reconciled = await reconcileFromProof(db,day,await readVerifiedLanguageAudio(db,day,bucket));
  if (reconciled.meta.changes) return reconciled;
  return reconcileFromProof(db,day,await readVerifiedLanguageAudio(db,day,bucket));
}

function reconcileFromProof(db:EvidenceDb,day:string,proof:LanguageAudioProof) {
  return db.prepare(`WITH ${languageAudioProofCtes}, ${languageReceiptsCtes}, targets AS MATERIALIZED (
    SELECT json_extract(v.value,'$.subjectId') AS subject_id,
      json_extract(v.value,'$.learnerId') AS learner_id,
      json_extract(v.value,'$.eligible') AS eligible,
      json_extract(v.value,'$.previousPrimaryId') AS previous_id, j.learning_day AS day
    FROM daily_cron_runs j, json_each(j.snapshot) v WHERE j.learning_day=?
  ), facts AS MATERIALIZED (
    SELECT t.*,
      (SELECT json_object('complete',receipt.complete,'lanes',json(receipt.lanes),'journeyId',CASE WHEN receipt.complete=1 THEN receipt.journey_id END) FROM language_receipts receipt
        WHERE receipt.learner_id=t.learner_id AND receipt.subject_id=t.subject_id AND receipt.learning_day=t.day) AS language_receipt,
      (SELECT l.id FROM learning_lessons l JOIN ai_jobs j ON j.id=l.origin_job_id
        JOIN json_each(j.outcome,'$.subjects') o JOIN json_each(o.value,'$.lessonIds') ids ON ids.value=l.id
        WHERE l.user_id=t.learner_id AND l.subject_id=t.subject_id AND l.assigned_date=t.day
        AND (l.slot='primary' OR (l.slot='review' AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=t.subject_id AND s.legacy_track IS NOT NULL)
          AND EXISTS(SELECT 1 FROM json_each(j.context_snapshot,'$.subjects') c WHERE json_extract(c.value,'$.subjectId')=t.subject_id AND json_extract(c.value,'$.slot.eligibleForPrimary')=0)))
        AND j.learner_id=t.learner_id AND (j.subject_id=t.subject_id OR j.subject_id IS NULL)
        AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled' AND j.learning_day=t.day AND j.status='succeeded' AND j.language_plan=0
        AND json_extract(o.value,'$.subjectId')=t.subject_id
        AND (j.assignment_protocol=0 OR ((${goalDeliverySavedSql}) AND (${goalDeliveryAudioVerifiedSql}))) LIMIT 1) AS saved_id,
      EXISTS(SELECT 1 FROM ai_jobs j JOIN json_each(j.outcome,'$.subjects') o
        WHERE j.learner_id=t.learner_id AND (j.subject_id=t.subject_id OR j.subject_id IS NULL)
        AND j.learning_day=t.day AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled'
        AND j.status IN ('succeeded','cancelled') AND (json_extract(j.outcome,'$.reason')='notebook_source_hold'
          OR j.language_plan=0 AND (json_extract(j.outcome,'$.goalAssignment.protocol')=1 OR json_extract(j.context_snapshot,'$.adaptive.mode')='none' OR EXISTS(
          SELECT 1 FROM json_each(j.context_snapshot,'$.subjects') c WHERE json_extract(c.value,'$.subjectId')=t.subject_id AND json_extract(c.value,'$.slot.eligibleForPrimary')=0)))
        AND json_extract(o.value,'$.subjectId')=t.subject_id AND json_extract(o.value,'$.status')='no_action') AS no_action,
      (t.previous_id IS NULL OR EXISTS(SELECT 1 FROM learning_lessons l WHERE l.id=t.previous_id AND l.user_id=t.learner_id AND l.subject_id=t.subject_id))
        AND NOT EXISTS(SELECT 1 FROM learning_lessons l JOIN ai_jobs j ON j.id=l.origin_job_id
          WHERE l.user_id=t.learner_id AND l.subject_id=t.subject_id AND l.assigned_date=t.day AND l.slot='primary'
          AND l.id IS NOT t.previous_id AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled')
        AND NOT EXISTS(SELECT 1 FROM language_assignments a JOIN ai_jobs j ON j.id=a.job_id
          WHERE a.learner_id=t.learner_id AND a.subject_id=t.subject_id AND a.learning_day=t.day
          AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled') AS unchanged
    FROM targets t
  ), evidence AS MATERIALIZED (
    SELECT *,CASE WHEN eligible=0 THEN CASE WHEN unchanged THEN 'unchanged' ELSE 'missing' END
      WHEN language_receipt IS NOT NULL THEN CASE WHEN json_extract(language_receipt,'$.complete')=0 THEN 'missing'
        WHEN EXISTS(SELECT 1 FROM json_each(language_receipt,'$.lanes') lane WHERE json_extract(lane.value,'$.status')='saved')
        THEN 'assigned' ELSE 'no_action' END
      WHEN saved_id IS NOT NULL THEN 'assigned' WHEN no_action THEN 'no_action' ELSE 'missing' END AS result FROM facts
  )
  UPDATE daily_cron_runs SET
    status=CASE WHEN json_extract(outcome,'$.baselineMissing')=1 THEN 'failed'
      WHEN EXISTS(SELECT 1 FROM evidence WHERE result='missing') THEN CASE WHEN status='failed' THEN 'failed' ELSE 'pending' END
      WHEN EXISTS(SELECT 1 FROM evidence WHERE eligible=1) THEN 'verified' ELSE 'no_work' END,
    outcome=json_patch(
      json_object('baselineMissing',json(CASE WHEN json_extract(outcome,'$.baselineMissing')=1 THEN 'true' ELSE 'false' END),'hadPhaseFailure',json(CASE WHEN status='failed' OR json_extract(outcome,'$.hadPhaseFailure')=1 THEN 'true' ELSE 'false' END),'subjects',json(coalesce((SELECT json_group_array(json_patch(json_object('subjectId',subject_id,'status',result),CASE WHEN language_receipt IS NOT NULL THEN json_patch(json_object('languageLanes',json_extract(language_receipt,'$.lanes')),
        CASE WHEN json_type(language_receipt,'$.journeyId')='text' THEN json_object('journeyId',json_extract(language_receipt,'$.journeyId')) ELSE '{}' END) WHEN saved_id IS NOT NULL THEN json_object('lessonId',saved_id) WHEN result='unchanged' AND previous_id IS NOT NULL THEN json_object('lessonId',previous_id) ELSE json('{}') END)) FROM evidence),'[]'))),
      CASE WHEN json_extract(outcome,'$.audioAlertRetry')=1 THEN json_object('audioAlertRetry',1) ELSE json('{}') END
    ),
    finished_at=? WHERE learning_day=? AND status<>'running' AND NOT (${hasUncheckedLanguageAudio('daily_cron_runs.learning_day')})`)
    .bind(...languageAudioProofBindings(proof),day,day,new Date().toISOString(),day).run();
}
