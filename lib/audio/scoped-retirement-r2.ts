import {canonical,type Job} from '../ai-jobs/context/common.ts';
import {createBackup,type LearningBackup} from '../backup-store.ts';
import {sha256Hex} from '../hash.ts';
import {freshGoalRecipe} from './goal-fresh-versions.ts';
import {readScopedAudioVersion} from './scoped-version.ts';
import {AUDIO_HASH} from './hash.mjs';
import {executeScopedRetirement,selectScopedRetirementCohort,type AbsenceReceipt,type ProtectedCheckpoint,
  type ScopedRetirementRow,type ScopedRetirementPort} from './scoped-retirement.ts';

const policy='new-scoped-ordinary-short-only/v1';
const goalPolicy='new-scoped-ordinary-and-fresh-goal-short/v2';
type PrivateBackup=Pick<R2Bucket,'get'|'put'>;
type Uploads=Pick<R2Bucket,'head'|'delete'>;
type Context={
  ENVIRONMENT?:string;DEPLOYMENT_ID?:string;GOAL_LISTEN_AUDIO_MANIFEST?:string;
  LEARN_SCOPED_AUDIO_RETIREMENT?:string;LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION?:string;
  DB?:D1Database;UPLOADS?:Uploads;BUCKET?:PrivateBackup;
};
type Gate={
  policy:typeof policy|typeof goalPolicy;environment:'staging'|'production';deploymentId:string;
  effectiveWriter:'verified';protectedRestore:'verified';copyCustody:'verified';verifiedAt:string;expiresAt:string;
};

const time=(x:unknown)=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
function gate(env:Context,at:Date):Gate|null{
  if(env.LEARN_SCOPED_AUDIO_RETIREMENT!=='1'||!env.LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION||
     env.LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION.length>1024||!Number.isFinite(+at))return null;
  try{
    const g=JSON.parse(env.LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION) as Gate;
    if(!g||Object.keys(g).length!==8||![policy,goalPolicy].includes(g.policy)||!['staging','production'].includes(g.environment)||
       g.environment!==env.ENVIRONMENT||g.deploymentId!==env.DEPLOYMENT_ID||g.deploymentId!=='learning-hub-'+g.environment||
       g.effectiveWriter!=='verified'||g.protectedRestore!=='verified'||g.copyCustody!=='verified'||
       !time(g.verifiedAt)||!time(g.expiresAt)||Date.parse(g.verifiedAt)>+at||Date.parse(g.expiresAt)<=+at||
       Date.parse(g.expiresAt)-Date.parse(g.verifiedAt)>30*24*60*60*1000)return null;
    return g;
  }catch{return null;}
}
const metadata={contentType:'application/json'};
const maxSnapshotBytes=32*1024*1024;
type Protected<T>={payload:T;version:string};
async function readJson<T>(bucket:PrivateBackup,key:string):Promise<Protected<T>|null> {
  const object=await bucket.get(key);
  if(!object)return null;
  if(object.key!==key||!object.version||object.size<=0||object.size>maxSnapshotBytes)throw Error('Protected recovery object unconfirmed');
  return {payload:await object.json<T>(),version:object.version};
}
async function writeOnce<T>(bucket:PrivateBackup,key:string,payload:T):Promise<Protected<T>|null>{
  const body=canonical(payload);
  if(new TextEncoder().encode(body).byteLength>maxSnapshotBytes)return null;
  const object=await bucket.put(key,body,{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:metadata});
  const read=await readJson<T>(bucket,key);
  return read&&canonical(read.payload)===body&&(!object||read.version===object.version)?read:null;
}
type StageRecord={checkpoint:ProtectedCheckpoint;lessonId:string;objectKey:string;snapshotObjectVersion:string};
function rowMatch(row:ScopedRetirementRow,r:StageRecord){
  const c=r.checkpoint;
  return r.lessonId===row.lesson_id&&r.objectKey===row.object_key&&c.hash===row.hash&&c.objectVersion===row.object_version&&
    c.evidenceHash===row.evidence_hash&&c.dispatchedAt===row.dispatched_at&&AUDIO_HASH.test(c.snapshotSha256);
}

function port(db:D1Database,bucket:Uploads,backups:PrivateBackup,g:Gate,at:Date,canAct:()=>boolean,manifest?:string):ScopedRetirementPort {
  const prefix=`learning-hub/${g.environment}/audio-retirement-proof/v1/`;
  const base=(hash:string)=>prefix+hash+'/';
  async function readProtectedCheckpoint(row:ScopedRetirementRow) {
    const stored=await readJson<StageRecord>(backups,base(row.hash)+'checkpoint.json');
    if(!stored||!rowMatch(row,stored.payload))return null;
    const snap=await readJson<LearningBackup>(backups,base(row.hash)+'snapshot.json');
    if(!snap||snap.version!==stored.payload.snapshotObjectVersion||
        await sha256Hex(canonical(snap.payload))!==stored.payload.checkpoint.snapshotSha256)return null;
    return stored.payload.checkpoint;
  }
  return {
    mode:'native-scoped-reviewed',
    // The D1 dispatch transition and schema triggers enforce the per-lesson
    // mutation barrier across Worker instances until confirmed absence.
    // R2 writer custody must still be verified independently.
    ...(g.policy===goalPolicy?{async verifyFreshGoal(row:ScopedRetirementRow){
      if(!canAct()||!manifest)return false;
      const job=await db.prepare(`SELECT j.* FROM scoped_goal_retirement_lesson g JOIN ai_jobs j ON j.id=g.job_id
        WHERE g.lesson_id=?`).bind(row.lesson_id).first<Job>();
      if(!job||!job.context_snapshot)return false;
      try{
        const context=JSON.parse(job.context_snapshot);
        const {contextHash,...basis}=context;
        if(context.goalFreshAudio!==1||contextHash!==job.context_hash||contextHash!=='sha256:'+await sha256Hex(canonical(basis)))return false;
        const recipe=await freshGoalRecipe(job,context.goalAssignment.listen,manifest);
        if(recipe?.lessonId!==row.lesson_id)return false;
        const variant=recipe?.variants.find(v=>v.hash===row.hash);
        if(!variant||variant.key!==row.object_key)return false;
        const item=await db.prepare("SELECT audio_hash_f,audio_hash_m,payload FROM lesson_items WHERE lesson_id=? AND stimulus='audio'").bind(row.lesson_id).first<{audio_hash_f:string;audio_hash_m:string;payload:string}>();
        const {hashF,hashM,durationMs,...audio}=JSON.parse(item?.payload??'{}').audio??{};
        if(item?.audio_hash_f!==recipe.variants[0].hash||item?.audio_hash_m!==recipe.variants[1].hash||
          hashF!==item.audio_hash_f||hashM!==item.audio_hash_m||canonical(audio)!==canonical(recipe.audio))return false;
        for(const v of recipe.variants){
          const saved=await readScopedAudioVersion(db,v.hash,row.lesson_id,v.role);
          if(!saved||saved.origin_job_id!==job.id||saved.object_key!==v.key||saved.lang!==recipe.audio.lang||saved.rate!==recipe.audio.rate||
             saved.voices!==JSON.stringify(v.voices)||saved.duration_ms<=0)return false;
          if(v.hash===row.hash&&(saved.object_version!==row.object_version||saved.byte_sha256!==row.byte_sha256))return false;
        }
        return true;
      }catch{return false;}
    }}:{}),
    head:key=>bucket.head(key),
    delete(key){
      if(!canAct()||!/^audio\/les_[a-f0-9]{20}\/[a-f0-9]{64}\.(wav|aac|m4a)$/.test(key))
        return Promise.reject(Error('Scoped audio retirement not authorized'));
      return bucket.delete(key);
    },
    async protectBeforeDelete(row){
      if(!canAct()||!row.dispatched_at||!row.evidence_hash)return null;
      const snapshot=await createBackup(db,'system:scoped-audio-retirement-checkpoint',at,g.deploymentId);
      // First rollout cannot certify a history-only checkpoint while it also
      // relies on sealed long originals not held by this protected path.
      if(snapshot.tables.listening_original_voices?.length)return null;
      const admitted=snapshot.tables.scoped_audio_retirements?.find(r=>r.hash===row.hash);
      if(!admitted||admitted.dispatched_at!==row.dispatched_at||admitted.evidence_hash!==row.evidence_hash||
          admitted.object_version!==row.object_version||admitted.removed_at!==null)return null;
      const versioned=await writeOnce(backups,base(row.hash)+'snapshot.json',snapshot);
      if(!versioned)return null;
      const checkpoint={snapshotSha256:await sha256Hex(canonical(snapshot)),hash:row.hash,
        objectVersion:row.object_version,evidenceHash:row.evidence_hash,dispatchedAt:row.dispatched_at};
      const verified=await writeOnce(backups,base(row.hash)+'checkpoint.json',{checkpoint,
        lessonId:row.lesson_id,objectKey:row.object_key,snapshotObjectVersion:versioned.version});
      return verified?readProtectedCheckpoint(row):null;
    },
    readProtectedCheckpoint,
    async recordConfirmedAbsence(receipt){
      if(!canAct())return false;
      const key=base(receipt.hash)+'absence.json';
      const stored=await readJson<AbsenceReceipt>(backups,key);
      if(stored){
        const {observedAt,...basis}=stored.payload;
        const {observedAt:requested,...expected}=receipt;
        return canonical(basis)===canonical(expected)&&time(observedAt)&&observedAt>=receipt.dispatchedAt&&observedAt<=requested
          ?observedAt:false;
      }
      return (await writeOnce(backups,key,receipt))?receipt.observedAt:false;
    },
  };
}

/** Internal binding adapter, no API endpoint. Default off and requires an
 * expiring exact-environment operator attestation in addition to the switch. */
export async function runScopedR2Retirement(env:Context,at=new Date(),clock:()=>Date=()=>new Date()){
  const authority=gate(env,at),{DB:db,UPLOADS:uploads,BUCKET:backups}=env;
  if(!authority||!db||!uploads||!backups)return {status:'off',examined:0,removed:0,held:0,uncertain:0};
  if(await db.prepare('SELECT 1 FROM listening_original_voices LIMIT 1').first())
    return {status:'extended-history-held',examined:0,removed:0,held:0,uncertain:0};
  const canAct=()=>{
    const current=gate(env,clock());
    return !!current&&canonical(current)===canonical(authority);
  };
  const cohort=await selectScopedRetirementCohort(db,at,authority.policy===goalPolicy);
  const managed=port(db,uploads,backups,authority,at,canAct,env.GOAL_LISTEN_AUDIO_MANIFEST);
  const proof={exactStoreVerified:true,effectiveWriterExclusive:true,custodyCopiesAbsent:true,historyRestoreVerified:true};
  const result={status:'checked',examined:0,removed:0,held:0,uncertain:0};
  for(const hash of cohort){
    result.examined++;
    if(!canAct()){result.held++;continue;}
    try {result[await executeScopedRetirement(db,managed,proof,hash,at)]++;}
    catch {result.uncertain++;}
  }
  return result;
}
