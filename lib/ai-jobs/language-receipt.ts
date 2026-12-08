import type { EvidenceDb } from '../evidence/submit.ts';
import type { LanguageSkill } from '../contracts/language-plan.ts';
import type { SpeakingLocale } from '../speaking/contracts.ts';

const savedListenReceipt = `j.language_plan=1 AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled'
  AND j.status='succeeded' AND json_extract(lane.value,'$.skill')='listen' AND json_extract(lane.value,'$.status')='saved'`;
export const languageAudioProofCtes = `verified_audio AS MATERIALIZED (SELECT value FROM json_each(?)),
  checked_audio_receipts AS MATERIALIZED (SELECT value FROM json_each(?))`;
export const hasUncheckedLanguageAudio = (daySql:string) => `EXISTS(
  SELECT 1 FROM ai_jobs j JOIN json_each(j.outcome,'$.languagePlan.lanes') lane
  WHERE j.learning_day=${daySql} AND ${savedListenReceipt}
    AND NOT EXISTS(SELECT 1 FROM checked_audio_receipts checked
      WHERE json_extract(checked.value,'$[0]')=j.id AND json_extract(checked.value,'$[1]') IS j.result_hash))`;

/** Reconciliation checks storage at the same time as the D1 receipt. */
export async function readVerifiedLanguageAudio(db:EvidenceDb, day:string, bucket?:Pick<R2Bucket,'head'>) {
  const {results=[]} = await db.prepare(`SELECT DISTINCT j.id AS job_id,j.result_hash,a.hash,a.r2_key,a.bytes
    FROM ai_jobs j JOIN json_each(j.outcome,'$.languagePlan.lanes') lane
    LEFT JOIN json_each(lane.value,'$.artifact.audioRefs') asset
    LEFT JOIN audio_assets a ON a.hash IN (json_extract(asset.value,'$[1]'),json_extract(asset.value,'$[2]'))
    WHERE j.learning_day=? AND ${savedListenReceipt}`)
    .bind(day).all<{job_id:string;result_hash:string|null;hash:string|null;r2_key:string|null;bytes:number|null}>();
  const checked = [...new Map(results.map(row=>[row.job_id,row.result_hash])).entries()];
  const assets = [...new Map(results.filter(row=>row.hash!==null).map(row=>[row.hash,row])).values()];
  const verified:string[]=[];
  for (let offset=0;bucket && offset<assets.length;offset+=6) {
    const matches = await Promise.all(assets.slice(offset,offset+6).map(async row=>{
      try { return row.r2_key && (await bucket.head(row.r2_key))?.size===row.bytes ? row.hash : null; }
      catch { return null; }
    }));
    verified.push(...matches.filter(hash=>hash!==null));
  }
  return {verified,checked};
}

export type LanguageAudioProof = Awaited<ReturnType<typeof readVerifiedLanguageAudio>>;
export const languageAudioProofBindings = (proof:LanguageAudioProof) => [JSON.stringify(proof.verified),JSON.stringify(proof.checked)];

// The job is aliased as j and the JSON lane as lane.
export const languageArtifactSavedSql = `EXISTS(
  SELECT 1 FROM language_assignments a LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id
  WHERE a.job_id=j.id AND a.learner_id=j.learner_id AND a.subject_id=j.subject_id
    AND a.learning_day=j.learning_day AND a.slot='primary'
    AND a.id=json_extract(lane.value,'$.assignmentId') AND a.skill=json_extract(lane.value,'$.skill')
    AND a.reader_lesson_id IS json_extract(lane.value,'$.readerLessonId')
    AND ((a.skill='speak' AND a.reader_lesson_id IS NULL AND a.scenario=json_extract(lane.value,'$.artifact.scenario')
      AND json_extract(a.scenario,'$.locale')=json_extract(j.context_snapshot,'$.languagePlan.speakingLocale')
      AND json_extract(a.scenario,'$.maxSeconds')=300)
    OR (a.skill<>'speak' AND l.origin_job_id=j.id AND l.user_id=j.learner_id AND l.subject_id=j.subject_id
      AND l.assigned_date=j.learning_day AND l.slot='primary' AND l.language_skill=a.skill
      AND json_array_length(lane.value,'$.artifact.itemIds') BETWEEN 3 AND 10
      AND (SELECT count(*) FROM lesson_items i WHERE i.lesson_id=l.id)=json_array_length(lane.value,'$.artifact.itemIds')
      AND NOT EXISTS(SELECT 1 FROM json_each(lane.value,'$.artifact.itemIds') item WHERE NOT EXISTS(
        SELECT 1 FROM lesson_items i WHERE i.lesson_id=l.id AND i.item_id=item.value
          AND i.learner_id=a.learner_id AND i.subject_id=a.subject_id))
      AND (a.skill<>'listen' OR json_array_length(lane.value,'$.artifact.audioRefs') BETWEEN 1 AND 4)
      AND (SELECT count(*) FROM lesson_items i WHERE i.lesson_id=l.id
        AND (i.audio_hash_f IS NOT NULL OR i.audio_hash_m IS NOT NULL))=coalesce(json_array_length(lane.value,'$.artifact.audioRefs'),0)
      AND NOT EXISTS(SELECT 1 FROM json_each(lane.value,'$.artifact.audioRefs') asset WHERE NOT EXISTS(
        SELECT 1 FROM lesson_items i JOIN audio_assets f ON f.hash=i.audio_hash_f JOIN audio_assets m ON m.hash=i.audio_hash_m
        WHERE i.lesson_id=l.id AND i.item_id=json_extract(asset.value,'$[0]')
          AND f.hash=json_extract(asset.value,'$[1]') AND m.hash=json_extract(asset.value,'$[2]')
          AND f.hash IN (SELECT value FROM verified_audio) AND m.hash IN (SELECT value FROM verified_audio)))))
)`;

// Materialize lanes before embedding the receipt in the nightly update or alert query.
// D1 enforces a lower expression-tree depth than the standalone SQLite test adapter.
export const languageReceiptsCtes = `language_jobs AS MATERIALIZED (
  SELECT id,learner_id,subject_id,learning_day,context_snapshot,outcome,status
  FROM ai_jobs WHERE learning_day=? AND language_plan=1 AND kind='plan' AND purpose='daily'
    AND trigger='scheduled' AND status IN ('succeeded','cancelled')
), language_lanes AS MATERIALIZED (
  SELECT j.id AS job_id,lane.key AS ordinal,lane.value,
    json_extract(lane.value,'$.skill') AS skill,json_extract(lane.value,'$.status') AS status,
    CASE json_extract(lane.value,'$.status')
      WHEN 'saved' THEN (${languageArtifactSavedSql})
      WHEN 'ineligible' THEN json_extract(lane.value,'$.assignmentId') IS NULL AND json_extract(lane.value,'$.readerLessonId') IS NULL
      WHEN 'not_selected' THEN json_extract(lane.value,'$.assignmentId') IS NULL AND json_extract(lane.value,'$.readerLessonId') IS NULL
      ELSE 0
    END AS valid
  FROM language_jobs j JOIN json_each(j.outcome,'$.languagePlan.lanes') lane
), language_receipts AS MATERIALIZED (
  SELECT j.id,j.learner_id,j.subject_id,j.learning_day,
    CASE WHEN json_extract(j.outcome,'$.languagePlan.subjectId')=j.subject_id
      AND json_extract(j.outcome,'$.languagePlan.learningDay')=j.learning_day
      AND json_array_length(j.outcome,'$.languagePlan.lanes')=4
      AND (SELECT count(DISTINCT skill) FROM language_lanes WHERE job_id=j.id AND skill IN ('read','write','listen','speak'))=4
      AND j.status=CASE WHEN EXISTS(SELECT 1 FROM language_lanes WHERE job_id=j.id AND status='saved')
        THEN 'succeeded' ELSE 'cancelled' END
      AND NOT EXISTS(SELECT 1 FROM language_lanes WHERE job_id=j.id AND NOT valid)
      AND (SELECT count(*) FROM language_assignments a WHERE a.job_id=j.id)=(
        SELECT count(*) FROM language_lanes WHERE job_id=j.id AND status='saved')
      AND (SELECT count(*) FROM learning_lessons l WHERE l.origin_job_id=j.id)=(
        SELECT count(*) FROM language_lanes WHERE job_id=j.id AND status='saved' AND skill<>'speak')
      THEN 1 ELSE 0 END AS complete,
    (SELECT json_group_array(json(value)) FROM (
      SELECT CASE WHEN status='saved' AND NOT valid THEN json_set(value,'$.status','missing') ELSE value END AS value
      FROM language_lanes WHERE job_id=j.id ORDER BY ordinal
    )) AS lanes
  FROM language_jobs j
)`;

/** Project a single notebook/day receipt. The nightly journal adds the storage proof. */
export async function readLanguageDayPlan(db: EvidenceDb, learner: string, subject: string, day: string, callLocale: SpeakingLocale | null) {
  const row = await db.prepare(`WITH j AS MATERIALIZED (
    SELECT id,learner_id,subject_id,learning_day,status,context_snapshot,outcome FROM ai_jobs
    WHERE learner_id=?1 AND subject_id=?2 AND learning_day=?3 AND language_plan=1
      AND kind='plan' AND purpose='daily' AND trigger='scheduled' ORDER BY created_at,id LIMIT 1
  ), verified_audio AS MATERIALIZED (
    SELECT DISTINCT a.hash AS value FROM j
    JOIN json_each(j.outcome,'$.languagePlan.lanes') lane
    JOIN json_each(lane.value,'$.artifact.audioRefs') asset
    JOIN audio_assets a ON a.hash IN (json_extract(asset.value,'$[1]'),json_extract(asset.value,'$[2]'))
  ), nightly_missing AS MATERIALIZED (
    SELECT json_extract(lane.value,'$.assignmentId') AS assignment_id FROM daily_cron_runs r
    JOIN json_each(r.outcome,'$.subjects') target JOIN json_each(target.value,'$.languageLanes') lane
    WHERE r.learning_day=?3 AND json_extract(target.value,'$.subjectId')=?2 AND json_extract(lane.value,'$.status')='missing'
  ), lanes AS MATERIALIZED (
    SELECT json_extract(lane.value,'$.skill') AS skill,json_extract(lane.value,'$.status') AS status,
      json_extract(lane.value,'$.reason') AS reason,json_extract(lane.value,'$.assignmentId') AS assignment_id,
      json_extract(lane.value,'$.readerLessonId') AS reader_id,
      EXISTS(SELECT 1 FROM language_assignments a WHERE a.id=json_extract(lane.value,'$.assignmentId') AND a.job_id=j.id
        AND a.skill='speak' AND a.completed_at IS NULL AND json_extract(a.scenario,'$.locale') IS NOT ?4) AS suspended,
      CASE WHEN j.status='succeeded' AND json_extract(lane.value,'$.status')='saved'
        AND NOT EXISTS(SELECT 1 FROM nightly_missing WHERE assignment_id=json_extract(lane.value,'$.assignmentId'))
        THEN (${languageArtifactSavedSql}) ELSE 0 END AS saved
    FROM j JOIN json_each(j.outcome,'$.languagePlan.lanes') lane
    WHERE json_extract(j.outcome,'$.languagePlan.subjectId')=j.subject_id
      AND json_extract(j.outcome,'$.languagePlan.learningDay')=j.learning_day
    ORDER BY lane.key
  )
  SELECT j.id,j.status,(SELECT json_group_array(json_object(
    'skill',skill,'status',status,'reason',reason,'saved',saved,'suspended',suspended,'id',coalesce(reader_id,assignment_id))) FROM lanes) AS lanes FROM j`)
    .bind(learner,subject,day,callLocale).first<{id:string;status:string;lanes:string}>();
  if (!row) return null;
  const lanes = JSON.parse(row.lanes) as {skill:LanguageSkill;status:string;reason:string|null;saved:number;suspended:number;id:string|null}[];
  return {
    id:row.id,status:row.status,learningDay:day,
    skills:lanes.filter(lane=>lane.saved && !lane.suspended).map(lane=>lane.skill),
    unavailableIds:lanes.flatMap(lane=>lane.status==='saved' && !lane.saved && lane.id ? [lane.id] : []),
    blocked:lanes.flatMap(lane=>lane.saved && !lane.suspended ? [] : [{
      skill:lane.skill,reason:lane.saved && lane.suspended ? 'call_unavailable' : lane.status==='saved' ? 'artifact_missing' :
        lane.status==='not_selected' && lane.reason!=='below_minutes' ? 'not_selected' : lane.reason ?? 'not_selected',
    }]),
  };
}
