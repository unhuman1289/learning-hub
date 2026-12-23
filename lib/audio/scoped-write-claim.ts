import type {EvidenceDb} from '../evidence/submit.ts';
import {matchesScopedAudioObject} from './lesson-key.mjs';

/** A single irreversible claim per scoped object key. If a PUT is uncertain,
 * preserve the claim and fail closed. Its immutable subsequent version
 * receipt closes the only admitted PUT before any retirement can begin. */
export async function claimScopedAudioWrite(db:Pick<EvidenceDb,'prepare'>,
    input:{hash:string;lessonId:string;jobId:string;key:string;at:Date}) {
  if(!input.key.startsWith('audio/'+input.lessonId+'/')||!matchesScopedAudioObject(input.hash,input.key,input.lessonId))return false;
  const claim=await db.prepare(`INSERT INTO scoped_audio_write_claims(hash,lesson_id,origin_job_id,object_key,claimed_at)
    SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM audio_assets WHERE hash=?)
      AND NOT EXISTS(SELECT 1 FROM scoped_audio_retirements WHERE hash=? OR object_key=?)
    ON CONFLICT DO NOTHING`).bind(input.hash,input.lessonId,input.jobId,input.key,input.at.toISOString(),
      input.hash,input.hash,input.key).run();
  return claim.meta.changes===1;
}
