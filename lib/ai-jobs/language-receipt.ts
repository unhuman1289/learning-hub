import type { EvidenceDb } from '../evidence/submit.ts';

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
      AND NOT EXISTS(SELECT 1 FROM json_each(lane.value,'$.artifact.audioRefs') asset WHERE NOT EXISTS(
        SELECT 1 FROM lesson_items i JOIN audio_assets f ON f.hash=i.audio_hash_f JOIN audio_assets m ON m.hash=i.audio_hash_m
        WHERE i.lesson_id=l.id AND i.item_id=json_extract(asset.value,'$[0]')
          AND f.hash=json_extract(asset.value,'$[1]') AND m.hash=json_extract(asset.value,'$[2]')
          AND f.hash IN (SELECT value FROM verified_audio) AND m.hash IN (SELECT value FROM verified_audio)))))
)`;

// Check the full planned set in both directions, including calls with no reader.
export const completeLanguageReceiptSql = `j.language_plan=1
  AND json_extract(j.outcome,'$.languagePlan.subjectId')=j.subject_id
  AND json_extract(j.outcome,'$.languagePlan.learningDay')=j.learning_day
  AND json_array_length(j.outcome,'$.languagePlan.lanes')=4
  AND (SELECT count(DISTINCT json_extract(lane.value,'$.skill'))
    FROM json_each(j.outcome,'$.languagePlan.lanes') lane
    WHERE json_extract(lane.value,'$.skill') IN ('read','write','listen','speak'))=4
  AND j.status=CASE WHEN EXISTS(
    SELECT 1 FROM json_each(j.outcome,'$.languagePlan.lanes') lane
    WHERE json_extract(lane.value,'$.status')='saved'
  ) THEN 'succeeded' ELSE 'cancelled' END
  AND NOT EXISTS(
    SELECT 1 FROM json_each(j.outcome,'$.languagePlan.lanes') lane
    WHERE CASE json_extract(lane.value,'$.status')
      WHEN 'saved' THEN NOT (${languageArtifactSavedSql})
      WHEN 'not_selected' THEN json_extract(lane.value,'$.assignmentId') IS NOT NULL OR json_extract(lane.value,'$.readerLessonId') IS NOT NULL
      WHEN 'ineligible' THEN json_extract(lane.value,'$.assignmentId') IS NOT NULL OR json_extract(lane.value,'$.readerLessonId') IS NOT NULL
      ELSE 1
    END
  )
  AND (SELECT count(*) FROM language_assignments a WHERE a.job_id=j.id)=(
    SELECT count(*) FROM json_each(j.outcome,'$.languagePlan.lanes') lane WHERE json_extract(lane.value,'$.status')='saved'
  )
  AND (SELECT count(*) FROM learning_lessons l WHERE l.origin_job_id=j.id)=(
    SELECT count(*) FROM json_each(j.outcome,'$.languagePlan.lanes') lane
    WHERE json_extract(lane.value,'$.status')='saved' AND json_extract(lane.value,'$.skill')<>'speak'
  )`;
