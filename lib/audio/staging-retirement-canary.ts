import {audioByteDigest} from './content-receipt.ts';
import {sha256Hex} from '../hash.ts';
import type {LearningBackup} from '../backup-store.ts';
import {backupColumns} from '../backup-contract.mjs';
import {claimScopedAudioWrite} from './scoped-write-claim.ts';
import {inspectScopedRetirement} from './scoped-retirement.ts';
import {runExactStagingQaRetirement} from './scoped-retirement-r2.ts';

type Env={ENVIRONMENT?:string;DEPLOYMENT_ID?:string;STAGING_AUDIO_RETIREMENT_QA?:string;
  LEARN_SCOPED_AUDIO_RETIREMENT?:string;LH_AUDIO_LESSON_KEYS?:string;OPENAI_GOAL_LISTEN_FRESH?:string;
  DB?:D1Database;UPLOADS?:R2Bucket;BUCKET?:R2Bucket};
function grant(env:Env,now:Date){
  if(env.ENVIRONMENT!=='staging'||env.DEPLOYMENT_ID!=='learning-hub-staging'||env.LEARN_SCOPED_AUDIO_RETIREMENT==='1'||env.LH_AUDIO_LESSON_KEYS==='1'||env.OPENAI_GOAL_LISTEN_FRESH==='1')return null;
  const match=env.STAGING_AUDIO_RETIREMENT_QA?.match(/^([a-f0-9]{20}):(\d{13})$/);
  if(!match||!Number.isFinite(+now)||+match[2]<=+now||+match[2]-+now>15*60*1000)return null;
  return match[1];
}

/** One owner-configured disposable fixture, no real learner/account, no login.
 * Like the existing private H3 staging fixture runner, generated IDs and a
 * blocked user avoid ordinary scheduling. Never retry a partial seed. */
export async function runStagingRetirementCanary(env:Env,at=new Date(),clock:()=>Date=()=>new Date()){
  const suffix=grant(env,at),{DB:db,UPLOADS:uploads,BUCKET:backups}=env;
  if(!suffix||!db||!uploads||!backups)return {status:'off'};
  const canAct=()=>grant(env,clock())===suffix;
  const learnerId='qa-audio-retirement-'+suffix,subjectId='sub_'+suffix,lessonId='les_'+suffix,jobId='qa-audio-retirement-job-'+suffix;
  const hash=await sha256Hex('qa-audio-retirement/v1/'+suffix),key='audio/'+lessonId+'/'+hash+'.wav';
  const prefix='learning-hub/staging/qa-audio-retirement/v1/'+suffix+'/';
  const skillId=learnerId+'-skill',attemptId=learnerId+'-attempt',submissionId=learnerId+'-submission',gradeId=learnerId+'-grade',errorId=learnerId+'-error';
  const submitted=new Date(+at-168*3600000).toISOString(),graded=new Date(+at-167*3600000).toISOString(),day=submitted.slice(0,10);
  const s=(sql:string,...args:unknown[])=>db.prepare(sql).bind(...args);
  const existing=await s('SELECT 1 FROM user WHERE id=? OR email=?',learnerId,learnerId+'@example.test').first();
  if(existing)return {status:'already-claimed'};
  const collision=await s(`SELECT 1 WHERE EXISTS(SELECT 1 FROM subjects WHERE id=?) OR EXISTS(SELECT 1 FROM learning_lessons WHERE id=?) OR EXISTS(SELECT 1 FROM ai_jobs WHERE id=?) OR EXISTS(SELECT 1 FROM audio_assets WHERE hash=? OR r2_key=?) OR EXISTS(SELECT 1 FROM scoped_audio_write_claims WHERE hash=? OR object_key=?) OR EXISTS(SELECT 1 FROM scoped_audio_retirements WHERE hash=? OR object_key=?)`,subjectId,lessonId,jobId,hash,key,hash,key,hash,key).first();
  if(collision||await uploads.head(key)||await backups.head(prefix+'proof/'+hash+'/snapshot.json')||!canAct())return {status:'collision-held'};
  const claim=await s("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'QA audio retirement',?,'learner','blocked',?) ON CONFLICT DO NOTHING",learnerId,learnerId+'@example.test',+at).run();
  if(claim.meta.changes!==1)return {status:'already-claimed'};
  // No automatic cleanup or repeat on uncertain transport; the blocked fixture
  // and immutable write witness remain available as evidence.
  if(!canAct())return {status:'held'};
  await db.batch([
    s("INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES(?,?,'QA audio retirement','skill','archived',?,?,?)",subjectId,learnerId,learnerId,submitted,graded),
    s("INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at) VALUES(?,'plan','daily','scheduled',?,?,?,30,'succeeded',?,?,?,?)",jobId,learnerId,subjectId,day,jobId,submitted,graded,graded),
  ]);
  if(!canAct()||!await claimScopedAudioWrite(db,{hash,lessonId,jobId,key,at})||!canAct())return {status:'held'};
  // Tiny deterministic 8 kHz mono PCM WAV: no provider or personal recording.
  const bytes=new Uint8Array(60),v=new DataView(bytes.buffer);bytes.set(new TextEncoder().encode('RIFF'),0);v.setUint32(4,52,true);bytes.set(new TextEncoder().encode('WAVEfmt '),8);v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,8000,true);v.setUint32(28,16000,true);v.setUint16(32,2,true);v.setUint16(34,16,true);bytes.set(new TextEncoder().encode('data'),36);v.setUint32(40,16,true);
  const digest=await audioByteDigest(bytes.buffer);const object=await uploads.put(key,bytes,{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'audio/wav'}});
  if(!object?.version||object.key!==key||object.size!==bytes.byteLength||!canAct())return {status:'held'};
  const read=await uploads.get(key);if(!read||read.version!==object.version||await audioByteDigest(await read.arrayBuffer())!==digest||!canAct())return {status:'held'};
  await db.batch([
    s("INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at) VALUES(?,'de-DE',1,'[]',1,?,?,?,?)",hash,bytes.byteLength,key,jobId,submitted),
    s('INSERT INTO audio_asset_digests VALUES(?,?)',hash,digest),
    s("INSERT INTO scoped_audio_versions VALUES(?,?,?,?,?,?,'f',?)",hash,lessonId,key,object.version,digest,bytes.byteLength,jobId),
    s("INSERT INTO learning_lessons(id,user_id,payload,assigned_date,updated,subject_id,package_version,completed_at,origin_job_id) VALUES(?,?,'{}',?,?,?,'3',?,?)",lessonId,learnerId,day,graded,subjectId,graded,jobId),
    s("INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,payload,created_at,stimulus,audio_hash_f) VALUES(?,'i1',?,?,'guided','recall','short','[]',1,1,'fixture','{}',?,'audio',?)",lessonId,learnerId,subjectId,submitted,hash),
    s("INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,graded_at) VALUES(?,?,?,'whole-lesson',?,'fixture','graded',?,?)",submissionId,learnerId,lessonId,submissionId,submitted,graded),
    s("INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at,stimulus) VALUES(?,?,?,?,'i1',?,'[]','recall',1,'fixture','none','lesson','graded',?,?,?,'audio')",attemptId,submissionId,learnerId,lessonId,subjectId,gradeId,day,submitted),
    s("INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at) VALUES(?,?,'auto','partial',.5,'kept',?)",gradeId,attemptId,graded),
    s("INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at) VALUES(?,?,?,'fixture','Fixture','active','user',?,?)",skillId,subjectId,learnerId,submitted,graded),
    s("INSERT INTO error_patterns(id,learner_id,subject_id,skill_id,label,label_norm,category,confidence,status,occurrences,days_seen,example_attempt_ids,first_seen_at,last_seen_at) VALUES(?,?,?,?,'Fixtured','fixtured','knowledge','confirmed','open',1,1,?,?,?)",errorId,learnerId,subjectId,skillId,JSON.stringify([attemptId]),submitted,graded),
  ]);
  const tooYoung=await inspectScopedRetirement(db,hash,new Date(+at-1));
  const eligible=await inspectScopedRetirement(db,hash,at);
  if(tooYoung||!eligible||eligible.object_version!==object.version||eligible.lesson_id!==lessonId||!canAct())return {status:'held'};
  const scopedSnapshot=async():Promise<LearningBackup>=>{
    const selectors:Record<string,[string,string]>={subjects:['id',subjectId],ai_jobs:['id',jobId],learning_lessons:['id',lessonId],lesson_items:['lesson_id',lessonId],submissions:['id',submissionId],attempts:['id',attemptId],grades:['id',gradeId],skills:['id',skillId],error_patterns:['id',errorId],audio_assets:['hash',hash],audio_asset_digests:['hash',hash],scoped_audio_versions:['hash',hash],scoped_audio_write_claims:['hash',hash],scoped_audio_retirements:['hash',hash]};
    const tables:LearningBackup['tables']=Object.fromEntries(Object.keys(backupColumns).map(name=>[name,[]]));
    const names=Object.keys(selectors),results=await db.batch(names.map(name=>s('SELECT '+backupColumns[name as keyof typeof backupColumns].join(',')+' FROM '+name+' WHERE '+selectors[name][0]+'=?',selectors[name][1])));
    for(let i=0;i<names.length;i++){if(results[i].results.length!==1)throw Error('QA fixture snapshot mismatch');tables[names[i]]=results[i].results as Record<string,unknown>[];}
    return {format:4,deploymentId:'learning-hub-staging',exportedAt:at.toISOString(),backupId:learnerId,tables};
  };
  const status=await runExactStagingQaRetirement(env,{hash,key,lessonId,learnerId,subjectId,jobId,prefix},at,canAct,scopedSnapshot);
  if(status!=='removed'||await uploads.head(key))return {status:'held'};
  const grade=await s('SELECT score,feedback FROM grades WHERE id=? AND attempt_id=?',gradeId,attemptId).first<{score:number;feedback:string}>(),error=await s('SELECT occurrences,label FROM error_patterns WHERE id=? AND learner_id=? AND subject_id=?',errorId,learnerId,subjectId).first<{occurrences:number;label:string}>();
  return {status:grade?.score===.5&&grade.feedback==='kept'&&error?.occurrences===1&&error.label==='Fixtured'?'removed':'held'};
}
