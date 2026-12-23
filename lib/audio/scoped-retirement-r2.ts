import {canonical,type Job} from '../ai-jobs/context/common.ts';
import {createBackup,type LearningBackup} from '../backup-store.ts';
import {sha256Hex} from '../hash.ts';
import {captureListeningExport,type ListeningCustodyReceipt} from './listening-export-custody.ts';
import {readLongCustody} from './scoped-long-custody.ts';
import {freshGoalRecipe} from './goal-fresh-versions.ts';
import {readScopedAudioVersion} from './scoped-version.ts';
import {AUDIO_HASH} from './hash.mjs';
import {executeScopedRetirement,selectScopedRetirementCohort,type AbsenceReceipt,type ProtectedCheckpoint,
  type ScopedRetirementRow,type ScopedRetirementPort,type LongAbsence} from './scoped-retirement.ts';

const policy='new-scoped-ordinary-short-only/v1';
const goalPolicy='new-scoped-ordinary-and-fresh-goal-short/v2';
const longPolicy='new-scoped-ordinary-goal-and-managed-long/v3';
type PrivateBackup=Pick<R2Bucket,'get'|'put'>;
type Uploads=Pick<R2Bucket,'head'|'delete'>&Partial<Pick<R2Bucket,'get'|'put'>>;
type Context={
  ENVIRONMENT?:string;DEPLOYMENT_ID?:string;GOAL_LISTEN_AUDIO_MANIFEST?:string;
  LEARN_SCOPED_AUDIO_RETIREMENT?:string;LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION?:string;
  DB?:D1Database;UPLOADS?:Uploads;BUCKET?:PrivateBackup;
};
type Gate={
  policy:typeof policy|typeof goalPolicy|typeof longPolicy;environment:'staging'|'production';deploymentId:string;
  effectiveWriter:'verified';protectedRestore:'verified';copyCustody:'verified';verifiedAt:string;expiresAt:string;
};

const time=(x:unknown)=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
function gate(env:Context,at:Date):Gate|null{
  if(env.LEARN_SCOPED_AUDIO_RETIREMENT!=='1'||!env.LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION||
     env.LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION.length>1024||!Number.isFinite(+at))return null;
  try{
    const g=JSON.parse(env.LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION) as Gate;
    if(!g||Object.keys(g).length!==8||![policy,goalPolicy,longPolicy].includes(g.policy)||!['staging','production'].includes(g.environment)||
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
type StageRecord={checkpoint:ProtectedCheckpoint;lessonId:string;objectKey:string;snapshotObjectVersion:string;listeningReceipt?:{receiptKey:string;receiptVersion:string;snapshotSha256:string}};
function rowMatch(row:ScopedRetirementRow,r:StageRecord){
  const c=r.checkpoint;
  return r.lessonId===row.lesson_id&&r.objectKey===row.object_key&&c.hash===row.hash&&c.objectVersion===row.object_version&&
    c.evidenceHash===row.evidence_hash&&c.dispatchedAt===row.dispatched_at&&AUDIO_HASH.test(c.snapshotSha256);
}

function port(db:D1Database,bucket:Uploads,backups:PrivateBackup,g:Pick<Gate,'policy'|'environment'|'deploymentId'>,at:Date,canAct:()=>boolean,manifest?:string,qa?:{prefix:string; snapshot:()=>Promise<LearningBackup>}):ScopedRetirementPort {
  const prefix=qa?.prefix??`learning-hub/${g.environment}/audio-retirement-proof/v1/`;
  const base=(hash:string)=>prefix+hash+'/';
  async function readProtectedCheckpoint(row:ScopedRetirementRow) {
    const stored=await readJson<StageRecord>(backups,base(row.hash)+'checkpoint.json');
    if(!stored||!rowMatch(row,stored.payload))return null;
    const snap=await readJson<LearningBackup>(backups,base(row.hash)+'snapshot.json');
    if(!snap||snap.version!==stored.payload.snapshotObjectVersion||
        await sha256Hex(canonical(snap.payload))!==stored.payload.checkpoint.snapshotSha256)return null;
    const listening=stored.payload.listeningReceipt;
    if(listening){
      if(!bucket.get||listening.snapshotSha256!==stored.payload.checkpoint.snapshotSha256)return null;
      const receipt=await bucket.get(listening.receiptKey);
      if(!receipt||receipt.version!==listening.receiptVersion||receipt.size>maxSnapshotBytes)return null;
      const metadata=await receipt.json<ListeningCustodyReceipt>();
      if(metadata.identity?.snapshotSha256!==listening.snapshotSha256||metadata.identity?.environment!==g.environment||
        metadata.identity?.deploymentId!==g.deploymentId)return null;
    }
    return stored.payload.checkpoint;
  }
  return {
    mode:'native-scoped-reviewed',
    // The D1 dispatch transition and schema triggers enforce the per-lesson
    // mutation barrier across Worker instances until confirmed absence.
    // R2 writer custody must still be verified independently.
    ...(g.policy!==policy?{async verifyFreshGoal(row:ScopedRetirementRow){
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
    ...(g.policy===longPolicy?{async retireLong(row:ScopedRetirementRow,checkpoint:ProtectedCheckpoint):Promise<LongAbsence|null>{
      if(!canAct())return null;
      const snapshot=await readJson<LearningBackup>(backups,base(row.hash)+'snapshot.json');
      const stage=await readJson<StageRecord>(backups,base(row.hash)+'checkpoint.json');
      let custody=await readLongCustody(db,row.hash);
      const frozen=snapshot?.payload.tables.scoped_long_audio_custody?.find(r=>r.hash===row.hash);
      if(!snapshot||!stage||!stage.payload.listeningReceipt||!custody||!frozen||custody.original_key!==row.object_key||
         custody.original_version!==row.object_version||custody.lesson_id!==row.lesson_id||
         custody.archive_key!==frozen.archive_key||custody.archive_version!==frozen.archive_version||!custody.archive_version||
         await sha256Hex(canonical(snapshot.payload))!==checkpoint.snapshotSha256)return null;
      const receiptObject=await bucket.get?.(stage.payload.listeningReceipt.receiptKey);
      if(!receiptObject||receiptObject.version!==stage.payload.listeningReceipt.receiptVersion||receiptObject.size>maxSnapshotBytes)return null;
      const receipt=await receiptObject.json<ListeningCustodyReceipt>();
      const exact=receipt.voices?.find(voice=>voice.hash===row.hash);
      if(receipt.identity?.snapshotSha256!==checkpoint.snapshotSha256||!exact||exact.object_key!==row.object_key||
         exact.object_version!==row.object_version||exact.byte_sha256!==row.byte_sha256||exact.bytes!==row.bytes||
         exact.archiveKey!==custody.archive_key||exact.archiveVersion!==custody.archive_version)return null;
      // The persisted D1 per-key marker is the only permission to dispatch
      // that component. A lost ACK is reconciled by an absence observation,
      // never a repeated key-only DELETE.
      for(const component of ['archive','original'] as const){
        custody=await readLongCustody(db,row.hash);if(!custody)return null;
        const key=component==='archive'?custody.archive_key:custody.original_key;
        const version=component==='archive'?custody.archive_version:custody.original_version;
        const dispatchColumn=component==='archive'?'archive_delete_dispatched_at':'original_delete_dispatched_at';
        const absentColumn=component==='archive'?'archive_absent_at':'original_absent_at';
        let dispatched=custody[dispatchColumn], absent=custody[absentColumn];
        const receiptKey=base(row.hash)+component+'-absence.json';
        if(!dispatched){
          const observed=await bucket.head(key);
          if(!canAct()||!observed||observed.key!==key||observed.version!==version||observed.size!==row.bytes)return null;
          const claimed=await db.prepare(`UPDATE scoped_long_audio_custody SET ${dispatchColumn}=? WHERE hash=? AND ${dispatchColumn} IS NULL AND archive_version=?`)
            .bind(at.toISOString(),row.hash,custody.archive_version).run();
          if(claimed.meta.changes!==1)return null;
          dispatched=at.toISOString();
          if(!canAct())return null;
          try{await bucket.delete(key);}catch{}
        }
        if(await bucket.head(key)!==null)return null;
        const basis={hash:row.hash,key,version,component,dispatchedAt:dispatched,snapshotSha256:checkpoint.snapshotSha256};
        const held=await readJson<typeof basis&{observedAt:string}>(backups,receiptKey);
        if(held){
          const {observedAt,...recorded}=held.payload;
          if(canonical(basis)!==canonical(recorded)||!time(observedAt)||observedAt<dispatched||observedAt>at.toISOString()||absent&&absent!==observedAt)return null;
          absent=observedAt;
        }else{
          if(absent||!canAct()||!await writeOnce(backups,receiptKey,{...basis,observedAt:at.toISOString()}))return null;
          absent=at.toISOString();
        }
        await db.prepare(`UPDATE scoped_long_audio_custody SET ${absentColumn}=? WHERE hash=? AND ${absentColumn} IS NULL AND ${dispatchColumn}=?`)
          .bind(absent,row.hash,dispatched).run();
      }
      custody=await readLongCustody(db,row.hash);
      if(!custody?.archive_version||!custody.original_delete_dispatched_at||!custody.archive_delete_dispatched_at||
        !custody.original_absent_at||!custody.archive_absent_at)return null;
      return {archiveKey:custody.archive_key,archiveVersion:custody.archive_version,
        originalDispatchedAt:custody.original_delete_dispatched_at,archiveDispatchedAt:custody.archive_delete_dispatched_at,
        originalAbsentAt:custody.original_absent_at,archiveAbsentAt:custody.archive_absent_at};
    }}:{}),
    head:key=>bucket.head(key),
    delete(key){
      if(!canAct()||!/^audio\/les_[a-f0-9]{20}\/[a-f0-9]{64}\.(wav|aac|m4a)$/.test(key))
        return Promise.reject(Error('Scoped audio retirement not authorized'));
      return bucket.delete(key);
    },
    async protectBeforeDelete(row){
      if(!canAct()||!row.dispatched_at||!row.evidence_hash)return null;
      const snapshot=qa?await qa.snapshot():await createBackup(db,'system:scoped-audio-retirement-checkpoint',at,g.deploymentId);
      // First rollout cannot certify a history-only checkpoint while it also
      // relies on sealed long originals not held by this protected path.
      if(snapshot.tables.listening_original_voices?.length&&g.policy!==longPolicy)return null;
      if(g.policy===longPolicy&&(!bucket.get||!bucket.put))return null;
      const listeningReceipt=g.policy===longPolicy?await captureListeningExport(snapshot,g.environment,bucket as Pick<R2Bucket,'get'|'put'>):null;
      const admitted=snapshot.tables.scoped_audio_retirements?.find(r=>r.hash===row.hash);
      if(!admitted||admitted.dispatched_at!==row.dispatched_at||admitted.evidence_hash!==row.evidence_hash||
          admitted.object_version!==row.object_version||admitted.removed_at!==null)return null;
      const versioned=await writeOnce(backups,base(row.hash)+'snapshot.json',snapshot);
      if(!versioned)return null;
      const checkpoint={snapshotSha256:await sha256Hex(canonical(snapshot)),hash:row.hash,
        objectVersion:row.object_version,evidenceHash:row.evidence_hash,dispatchedAt:row.dispatched_at};
      const verified=await writeOnce(backups,base(row.hash)+'checkpoint.json',{checkpoint,
        lessonId:row.lesson_id,objectKey:row.object_key,snapshotObjectVersion:versioned.version,...(listeningReceipt&&{listeningReceipt})});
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
export async function runScopedR2Retirement(env:Context,at=new Date(),clock:()=>Date=()=>new Date(),reconcileOnly=false){
  const authority=gate(env,at),{DB:db,UPLOADS:uploads,BUCKET:backups}=env;
  if(!authority||!db||!uploads||!backups)return {status:'off',examined:0,removed:0,held:0,uncertain:0};
  if(authority.policy===longPolicy&&(!uploads.get||!uploads.put))return {status:'off',examined:0,removed:0,held:0,uncertain:0};
  if(authority.policy!==longPolicy&&await db.prepare('SELECT 1 FROM listening_original_voices LIMIT 1').first())
    return {status:'extended-history-held',examined:0,removed:0,held:0,uncertain:0};
  const canAct=()=>{
    const current=gate(env,clock());
    return !!current&&canonical(current)===canonical(authority);
  };
  const cohort=reconcileOnly?(authority.policy===longPolicy?(await db.prepare('SELECT hash FROM scoped_audio_retirements WHERE dispatched_at IS NOT NULL AND removed_at IS NULL ORDER BY dispatched_at,hash LIMIT 4').all<{hash:string}>()).results.map(row=>row.hash):[]):await selectScopedRetirementCohort(db,at,authority.policy!==policy,authority.policy===longPolicy);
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

/** Internal staging-only QA command. The only caller is the scheduled synthetic
 * fixture; never use this to authorize production or another existing lesson. */
export async function runExactStagingQaRetirement(env:Context,scope:{hash:string;lessonId:string;key:string;learnerId:string;subjectId:string;jobId:string;prefix:string},at:Date,canAct:()=>boolean,snapshot:()=>Promise<LearningBackup>){
  const {DB:db,UPLOADS:uploads,BUCKET:backups}=env;
  if(env.ENVIRONMENT!=='staging'||env.DEPLOYMENT_ID!=='learning-hub-staging'||env.LEARN_SCOPED_AUDIO_RETIREMENT==='1'||!db||!uploads||!backups||!canAct())return 'held';
  const suffix=scope.learnerId.match(/^qa-audio-retirement-([a-f0-9]{20})$/)?.[1];
  if(!suffix||scope.lessonId!=='les_'+suffix||scope.subjectId!=='sub_'+suffix||scope.jobId!=='qa-audio-retirement-job-'+suffix||
     scope.prefix!=='learning-hub/staging/qa-audio-retirement/v1/'+suffix+'/'||scope.key!=='audio/'+scope.lessonId+'/'+scope.hash+'.wav'||scope.hash!==await sha256Hex('qa-audio-retirement/v1/'+suffix))return 'held';
  const owned=await db.prepare(`SELECT 1 FROM user u JOIN subjects s ON s.learner_id=u.id JOIN learning_lessons l ON l.user_id=u.id AND l.subject_id=s.id
    JOIN ai_jobs j ON j.id=l.origin_job_id AND j.learner_id=u.id AND j.subject_id=s.id JOIN scoped_audio_versions v ON v.lesson_id=l.id AND v.origin_job_id=j.id
    WHERE u.id=? AND u.email=? AND u.status='blocked' AND s.id=? AND s.status='archived' AND l.id=? AND j.id=? AND v.hash=? AND v.object_key=?`)
    .bind(scope.learnerId,scope.learnerId+'@example.test',scope.subjectId,scope.lessonId,scope.jobId,scope.hash,scope.key).first();
  if(!owned||!canAct())return 'held';
  const exact=(key:string)=>{if(key!==scope.key)throw Error('QA audio scope mismatch');return key;};
  const bucket:Uploads={head:key=>uploads.head(exact(key)),delete:async key=>{if(typeof key!=='string'||!canAct())throw Error('QA authorization expired');return uploads.delete(exact(key));}};
  const receipts=new Set(['snapshot.json','checkpoint.json','absence.json'].map(name=>scope.prefix+'proof/'+scope.hash+'/'+name));
  const proofBucket:PrivateBackup={get:key=>{if(!receipts.has(key))throw Error('QA checkpoint scope mismatch');return backups.get(key);},put:(key,value,options)=>{if(!canAct()||!receipts.has(key))throw Error('QA checkpoint scope mismatch');return backups.put(key,value,options);}};
  const managed=port(db,bucket,proofBucket,{policy,environment:'staging',deploymentId:'learning-hub-staging'},at,canAct,undefined,{prefix:scope.prefix+'proof/',snapshot});
  // Synthetic ownership is exact and unique, never an effective-wide writer attestation.
  return executeScopedRetirement(db,managed,{exactStoreVerified:true,effectiveWriterExclusive:true,custodyCopiesAbsent:true,historyRestoreVerified:true},scope.hash,at);
}
