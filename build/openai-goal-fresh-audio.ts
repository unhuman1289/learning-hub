import {claimScopedAudioWrite} from '../lib/audio/scoped-write-claim.ts';
import {readGoalListenProof,type GoalListenBindings} from '../lib/ai-jobs/goal-listen.ts';
import {markFreshGoalSpeechAttempt,reserveFreshGoalAudio} from '../lib/audio/goal-fresh-admission.ts';
import {audioByteDigest,readVerifiedAudioBytes} from '../lib/audio/content-receipt.ts';
import {createAudioObject} from '../lib/audio/create.ts';
import {insertScopedAudioVersion} from '../lib/audio/scoped-version.ts';
import {pcmWav,pcmWavDurationMs,MAX_PCM_WAV_BYTES} from '../lib/audio/wav.ts';
import type {Job} from '../lib/ai-jobs/context/common.ts';
import type {EvidenceDb} from '../lib/evidence/submit.ts';
import {speech,speechJobLimit} from './openai-tts.ts';

type Bindings=GoalListenBindings & {OPENAI_SPEECH_MAX_PER_JOB?:string};
type Writer=Pick<R2Bucket,'put'|'head'|'get'>;

/** Only the existing native Goal queue uses this path. The current authorized
 * script is validated before any permit. Every socket follows a separate
 * durable one-use turn marker; the ordinary speech accounting path is unused
 * here because the full actual per-job charge has already been booked in D1. */
export async function prepareFreshGoalAudio(db:EvidenceDb,bucket:Writer,job:Job,result:unknown,env:Bindings,
    deadline:number,verify:()=>Promise<Job>,fetcher:typeof fetch){
  const enabled=()=>env.OPENAI_GOAL_LISTEN_FRESH==='1'&&env.OPENAI_ENABLED==='true'&&!!env.OPENAI_API_KEY;
  if(!enabled())return [{path:'/goalAssignment',code:'goal_audio_missing',message:'Lượt tạo mới âm thanh chưa được cấp.'}];
  const proof=await readGoalListenProof(db,job,result,env,async(recipe,authority)=>{
    // Never start within the existing persistence reserve or after expiry.
    const within=()=>Number.isFinite(deadline)&&deadline-Date.now()>0;
    const policy=()=>({enabled:env.OPENAI_GOAL_LISTEN_FRESH==='1',
      providerPermit:env.OPENAI_ENABLED==='true'&&!!env.OPENAI_API_KEY,maxPerJob:speechJobLimit(env.OPENAI_SPEECH_MAX_PER_JOB)});
    const current=await verify();
    if(!within()||!enabled()||!await reserveFreshGoalAudio(db,policy(),current,recipe,authority))return false;
    const signal=AbortSignal.timeout(Math.max(1,Math.min(90_000,deadline-Date.now())));
    const variants=await Promise.allSettled(recipe.variants.map(async(variant,roleIndex)=>{
      const turns=await Promise.allSettled(recipe.audio.lines.map(async(line,lineIndex)=>{
        if(!within()||signal.aborted||!enabled())throw Error('Fresh Goal audio expired');
        const live=await verify();
        if(!await markFreshGoalSpeechAttempt(db,policy(),live,recipe,roleIndex*4+lineIndex,authority)||
            !within()||signal.aborted||!enabled())throw Error('Fresh Goal audio not authorized');
        return speech(recipe.audio,line,variant.voices[line.speaker==='a'?0:1],env.OPENAI_API_KEY!,fetcher,signal,
          {path:'/goalAssignment/listen',variant:variant.role});
      }));
      if(turns.some(turn=>turn.status==='rejected'))throw Error('Fresh Goal audio not available');
      const bytes=pcmWav(turns.map(turn=>(turn as PromiseFulfilledResult<Uint8Array>).value));
      if(bytes.byteLength>MAX_PCM_WAV_BYTES)throw Error('Fresh Goal audio too large');
      const duration=pcmWavDurationMs(bytes);
      if(!duration)throw Error('Fresh Goal audio invalid');
      const digest=await audioByteDigest(bytes);
      return {variant,bytes,duration,digest};
    }));
    if(variants.some(item=>item.status==='rejected'))return false;
    const [f,m]=variants.map(item=>(item as PromiseFulfilledResult<{variant:typeof recipe.variants[number];
      bytes:ArrayBuffer;duration:number;digest:string}>).value);
    if(f.digest===m.digest||!within()||!enabled())return false;
    const publish = [];
    for(const {variant,bytes,duration,digest} of [f,m]){
      await verify();
      if(!within()||!enabled()||!await claimScopedAudioWrite(db,{hash:variant.hash,lessonId:recipe.lessonId,
          jobId:job.id,key:variant.key,at:new Date()}))return false;
      const object=await createAudioObject(bucket,{kind:'lesson',hash:variant.hash,lessonId:recipe.lessonId,
        mime:'audio/wav',bytes,durationMs:duration});
      // Existing/ambiguous objects are not adopted or replaced.
      if(!object||!await readVerifiedAudioBytes(bucket,variant.key,bytes.byteLength,digest,object.version))return false;
      publish.push(
        db.prepare(`INSERT INTO audio_assets(hash,r2_key,lang,rate,voices,bytes,duration_ms,created_job_id,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).bind(variant.hash,variant.key,recipe.audio.lang,recipe.audio.rate,
          JSON.stringify(variant.voices),bytes.byteLength,duration,job.id,new Date().toISOString()),
        db.prepare('INSERT INTO audio_asset_digests(hash,byte_sha256) VALUES(?,?)').bind(variant.hash,digest),
        insertScopedAudioVersion(db,{hash:variant.hash,lesson_id:recipe.lessonId,object_key:variant.key,object_version:object.version,
          byte_sha256:digest,bytes:bytes.byteLength,voice_role:variant.role,origin_job_id:job.id}),
      );
    }
    const live=await verify(), token=crypto.randomUUID();
    if(!within()||!enabled())return false;
    await db.batch([
      db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,EXISTS(SELECT 1 FROM ai_jobs
        WHERE id=? AND status='leased' AND lease_token_sha256=? AND apply_token IS NULL
          AND lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
          AND (SELECT count(*) FROM goal_fresh_audio_attempts WHERE job_id=ai_jobs.id)=8 AND (${authority.sql}))`)
        .bind(token,live.id,live.lease_token_sha256,...authority.bindings),
      ...publish,db.prepare('DELETE FROM ai_apply_guards WHERE token=?').bind(token),
    ]);
    return true;
  });
  return proof.issue?[proof.issue]:[];
}
