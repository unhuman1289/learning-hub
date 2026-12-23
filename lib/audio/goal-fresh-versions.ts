import {canonical,type Job} from '../ai-jobs/context/common.ts';
import {goalListenEntry,type GoalListenSnapshot} from '../contracts/goal-assignment.ts';
import {audioSpec} from '../contracts/lesson-package-v3.ts';
import type {EvidenceDb} from '../evidence/submit.ts';
import {sha256Hex} from '../hash.ts';
import {goalListenAssetVoices,parseGoalListenManifest,type GoalListenAssetBindings} from './goal-listen-assets.ts';
import {audioObjectKey,lessonAudioVariant,plannedAudioLessonId} from './lesson-key.mjs';
import {verifiedScopedAudioVersion} from './scoped-version.ts';

/** Use only after the actual Goal job's authority and placement were verified.
 * Old digests attest to which catalogue was approved, not fresh output bytes. */
export async function freshGoalRecipe(job:Job,listen:GoalListenSnapshot,manifestRaw:string|undefined){
  if(job.kind!=='plan'||job.assignment_protocol!==1||!job.subject_id||
      !(job.purpose==='daily'||job.purpose==='request'&&job.ref_id))return null;
  const entry=goalListenEntry(listen);
  const manifest=parseGoalListenManifest(manifestRaw);
  if(!entry||!manifest||listen.renderManifestVersion!==manifest.version)return null;
  const pinned=manifest.entries.get(entry.id);
  if(!pinned||pinned.f!==listen.byteDigests.f||pinned.m!==listen.byteDigests.m||
     await sha256Hex(canonical({version:manifest.version,entries:Object.fromEntries(manifest.entries)}))!==listen.renderManifestSha256||
     await sha256Hex(canonical(entry.audio))!==listen.entryDigest)return null;
  const audio=audioSpec.parse(entry.audio);
  if(audio.lines.length!==4)return null;
  const target=job.purpose==='daily'?{kind:'subject',subjectId:job.subject_id,slot:'primary'}:
    {kind:'request',requestId:job.ref_id};
  const lessonId=await plannedAudioLessonId(job.id,target);
  const variant = async (role:'f'|'m')=>{
    const derived=await lessonAudioVariant(lessonId,audio,goalListenAssetVoices,role);
    return {...derived,key:audioObjectKey(derived.hash,'audio/wav',lessonId),role};
  };
  return {lessonId,entry,audio,variants:await Promise.all([variant('f'),variant('m')])};
}

export async function verifyFreshGoalPair(db:EvidenceDb,bucket:NonNullable<GoalListenAssetBindings['UPLOADS']>,
    job:Job,recipe:NonNullable<Awaited<ReturnType<typeof freshGoalRecipe>>>) {
  const values=await Promise.all(recipe.variants.map(async variant=>{
    const row=await verifiedScopedAudioVersion(db,bucket,variant.hash,recipe.lessonId,variant.role);
    if(!row||row.object_key!==variant.key||row.origin_job_id!==job.id||row.lang!==recipe.audio.lang||
       row.rate!==recipe.audio.rate||row.voices!==JSON.stringify(variant.voices)||
       !Number.isSafeInteger(row.duration_ms)||row.duration_ms<=0)return null;
    return row;
  }));
  const [f,m]=values;
  if(!f||!m||f.byte_sha256===m.byte_sha256||f.object_version===m.object_version)return null;
  return {f,m};
}
