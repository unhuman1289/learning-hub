import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {memoryDb} from './d1-adapter.mjs';
import {inspectScopedRetirement} from '../lib/audio/scoped-retirement.ts';
import {runScopedR2Retirement} from '../lib/audio/scoped-retirement-r2.ts';
import {buildRestoreSql} from '../lib/backup-contract.mjs';
import {completeLesson} from '../lib/lesson-v2/actions.ts';
import {claimScopedAudioWrite} from '../lib/audio/scoped-write-claim.ts';

test('default-off real local Workerd D1/R2 adapter: exact custody, one deletion, protected history restore and old/shared/open/unfinished holds',async t=>{
  const {Miniflare}=await import('miniflare');
  const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'synthetic-audio-retirement-only'},r2Buckets:{UPLOADS:'synthetic-uploads-only',BACKUPS:'synthetic-backups-only'},
    compatibilityDate:'2026-05-15'});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB'), uploads=await mf.getR2Bucket('UPLOADS'), backups=await mf.getR2Bucket('BACKUPS');
  const schema=memoryDb({through:'0111'}); t.after(()=>schema.sqlite.close());
  const definitions=schema.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END,rowid`).all();
  await db.batch(definitions.map(row=>db.prepare(row.sql)));
  const submitted='2026-03-25T10:00:00.000Z',graded='2026-03-25T10:10:00.000Z',after=new Date('2026-04-01T10:00:00.000Z');
  const bytes=new Uint8Array([1,0,2,0,3,0,4,0]), digest=createHash('sha256').update(bytes).digest('hex');
  const exec=async(sql,...args)=>(await db.prepare(sql).bind(...args).run()).meta.changes;
  await exec("INSERT INTO user(id,name,email,role,status,updated_at) VALUES('fictional','Fixture','fixture@example.test','learner','active',1)");
  await exec("INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES('de','fictional','Fixture','skill','active','fictional',?,?)",submitted,graded);
  const cases={};
  for(const [suffix,day] of [['1','2026-03-25'],['2','2026-03-26'],['3','2026-03-27'],
    ['4','2026-03-28'],['5','2026-03-29'],['6','2026-03-30']]){
    const hash=suffix.repeat(64), lessonId='les_'+suffix.repeat(20),jobId='fictional-'+suffix;
    const legacy=suffix==='6';
    const key=legacy?'audio/'+hash+'.m4a':'audio/'+lessonId+'/'+hash+'.m4a';
    await exec(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
      VALUES(?,'plan','daily','scheduled','fictional','de',?,30,'succeeded',?,?,?,?)`,jobId,day,jobId,submitted,graded,graded);
    const input={hash,lessonId,jobId,key,at:new Date(submitted)};
    assert.equal(await claimScopedAudioWrite(db,input),!legacy);
    assert.equal(await claimScopedAudioWrite(db,input),false);
    const start=await uploads.put(key,bytes,{onlyIf:{etagDoesNotMatch:'*'}});
    assert(start?.version);
    await exec(`INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      VALUES(?,'de-DE',1,'[]',1000,?,?,?,?)`,hash,bytes.byteLength,key,jobId,submitted);
    await exec('INSERT INTO audio_asset_digests VALUES(?,?)',hash,digest);
    if(!legacy)await exec("INSERT INTO scoped_audio_versions VALUES(?,?,?,?,?,?,'f',?)",hash,lessonId,key,start.version,digest,bytes.byteLength,jobId);
    await exec(`INSERT INTO learning_lessons(id,user_id,payload,assigned_date,updated,subject_id,package_version,completed_at,origin_job_id)
      VALUES(?,'fictional','{}',?,?,'de','3',?,?)`,lessonId,day,graded,graded,jobId);
    await exec(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,
      auto_gradable,prompt_hash,payload,created_at,stimulus,audio_hash_f)
      VALUES(?,'i1','fictional','de','guided','recall','short','[]',1,1,'fixture','{}',?,'audio',?)`,lessonId,submitted,hash);
    await exec(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,graded_at)
      VALUES(?,'fictional',?,'whole-lesson',?,'fixture','graded',?,?)`,suffix+'s',lessonId,suffix+'s',submitted,graded);
    await exec(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,
      context,status,current_grade_id,day,created_at,stimulus)
      VALUES(?,?,'fictional',?,'i1','de','[]','recall',1,'fixture','none','lesson','graded',?, ?,?,'audio')`,
      suffix+'a',suffix+'s',lessonId,suffix+'g',day,submitted);
    await exec("INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at) VALUES(?,?,'auto','partial',.5,'kept',?)",
      suffix+'g',suffix+'a',graded);
    if(suffix==='3')await exec('UPDATE learning_lessons SET completed_at=NULL WHERE id=?',lessonId);
    if(suffix==='5')await exec("UPDATE submissions SET status='grading' WHERE id=?",suffix+'s');
    if(suffix==='4'){
      await exec(`INSERT INTO learning_lessons(id,user_id,payload,assigned_date,updated,subject_id,package_version)
        VALUES('another-open','fictional','{}','2026-03-24',?,'de','3')`,graded);
      await exec(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,
        auto_gradable,prompt_hash,payload,created_at,stimulus,audio_hash_f)
        VALUES('another-open','i1','fictional','de','guided','recall','short','[]',1,1,'fixture','{}',?,'audio',?)`,submitted,hash);
    }
    cases[suffix]={hash,key,start,input};
  }
  const exact=cases['1'],wrong=cases['2'];
  assert.equal(await inspectScopedRetirement(db,exact.hash,new Date(+after-1)),null);
  assert(await inspectScopedRetirement(db,exact.hash,after));
  const other=await uploads.put(wrong.key,bytes);
  assert.equal(other.etag,wrong.start.etag);
  assert.notEqual(other.version,wrong.start.version);
  await exec(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES('fixture-skill','de','fictional','fixture','Fixture','active','user',?,?)`,submitted,graded);
  await exec(`INSERT INTO error_patterns(id,learner_id,subject_id,skill_id,label,label_norm,category,confidence,status,occurrences,days_seen,
    example_attempt_ids,first_seen_at,last_seen_at) VALUES('fixture-pattern','fictional','de','fixture-skill','Fixtured','fixtured',
    'knowledge','confirmed','open',1,1,'["1a"]',?,?)`,submitted,graded);
  for(const digit of ['3','4','5','6'])assert.equal(await inspectScopedRetirement(db,cases[digit].hash,after),null);
  let localDeletes=0, holdFirstAbsence=true, observedCheckpoint=false;
  const prefix='learning-hub/staging/audio-retirement-proof/v1/'+exact.hash+'/';
  const env={ENVIRONMENT:'staging',DEPLOYMENT_ID:'learning-hub-staging',DB:db,
    UPLOADS:{head:key=>uploads.head(key),async delete(key){
      assert.equal(key,exact.key,'key-only deletion may not touch held files');
      observedCheckpoint=!!await backups.head(prefix+'checkpoint.json')&&!!await backups.head(prefix+'snapshot.json');
      assert.equal(observedCheckpoint,true);
      // Actual D1 writes during the awaited R2 deletion interval, after
      // the final application eligibility check. Neither the old direct
      // write path nor the normal completion action can reopen this lesson.
      const lesson=exact.input.lessonId;
      await assert.rejects(completeLesson(db,'fictional',lesson,false,graded,after),/audio_retirement_(inflight|expired)/);
      await assert.rejects(exec("UPDATE submissions SET status='grading' WHERE id=?",'1s'),/audio_retirement_inflight/);
      await assert.rejects(exec('UPDATE grades SET score=.75 WHERE id=?','1g'),/audio_retirement_inflight/);
      await assert.rejects(exec("INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,created_at) VALUES('race','1a','1g','fictional','fictional','other','fixture',?)",graded),/audio_retirement_inflight/);
      assert.equal(await exec('UPDATE grades SET feedback=? WHERE id=?','other lesson remains editable','5g'),1);
      assert.equal((await db.prepare("SELECT score FROM grades WHERE id='1g'").first()).score,.5);
      localDeletes++;
      await uploads.delete(key);
      throw Error('artificial lost ack after local Workerd deletion');
    }},
    BUCKET:{get:key=>backups.get(key),async put(key,body,options){
      if(holdFirstAbsence&&key.endsWith('/absence.json')){holdFirstAbsence=false;return null;}
      return backups.put(key,body,options);
    }},
  };
  assert.deepEqual(await runScopedR2Retirement(env,after,()=>after),{status:'off',examined:0,removed:0,held:0,uncertain:0});
  assert.equal(localDeletes,0);
  env.LEARN_SCOPED_AUDIO_RETIREMENT='1';
  const attestation={policy:'new-scoped-ordinary-short-only/v1',environment:'staging',deploymentId:'learning-hub-staging',
    effectiveWriter:'verified',protectedRestore:'verified',copyCustody:'verified',verifiedAt:'2026-04-01T09:00:00.000Z',
    expiresAt:'2026-04-02T09:00:00.000Z'};
  env.LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION=JSON.stringify({...attestation,deploymentId:'wrong'});
  assert.equal((await runScopedR2Retirement(env,after,()=>after)).status,'off');
  env.LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION=JSON.stringify(attestation);
  const initial=await runScopedR2Retirement(env,after,()=>after);
  assert.deepEqual(initial,{status:'checked',examined:2,removed:0,held:1,uncertain:1});
  assert.equal(localDeletes,1);
  assert(observedCheckpoint);
  assert.equal(await uploads.head(exact.key),null);
  assert.equal(await claimScopedAudioWrite(db,exact.input),false);
  assert.equal((await db.prepare('SELECT removed_at FROM scoped_audio_retirements WHERE hash=?').bind(exact.hash).first()).removed_at,null);
  // No timeout release on an uncertain absence receipt; normal completion
  // is still fenced in the exact lesson until reconciliation.
  await assert.rejects(completeLesson(db,'fictional',exact.input.lessonId,false,graded,after),/audio_retirement_(inflight|expired)/);
  const second=await runScopedR2Retirement(env,after,()=>after);
  assert.deepEqual(second,{status:'checked',examined:2,removed:1,held:1,uncertain:0});
  assert.equal(localDeletes,1);
  assert.equal((await uploads.head(wrong.key)).version,other.version);
  for(const digit of ['3','4','5','6'])assert.equal((await uploads.head(cases[digit].key)).version,cases[digit].start.version);
  assert.equal((await db.prepare('SELECT score FROM grades WHERE id=?').bind('1g').first()).score,.5);
  assert.equal((await db.prepare("SELECT label FROM error_patterns WHERE id='fixture-pattern'").first()).label,'Fixtured');
  const snapshot=await (await backups.get(prefix+'snapshot.json')).json();
  const effect=await (await backups.get(prefix+'absence.json')).json();
  const restored=memoryDb({through:'0111'}); t.after(()=>restored.sqlite.close());
  restored.sqlite.exec(buildRestoreSql(snapshot,{trustedHistorySnapshotSha256:effect.snapshotSha256,trustedHistoryAbsences:[effect]}));
  assert.equal(restored.sqlite.prepare("SELECT score FROM grades WHERE id='1g'").get().score,.5);
  assert.equal(restored.sqlite.prepare("SELECT label FROM error_patterns WHERE id='fixture-pattern'").get().label,'Fixtured');
  assert.equal(restored.sqlite.prepare('SELECT removed_at FROM scoped_audio_retirements WHERE hash=?').get(exact.hash).removed_at,
    effect.observedAt);
  // Existing grade corrections and disputes are allowed after confirmed
  // removal, while replay/new work cannot be reopened.
  await assert.rejects(completeLesson(db,'fictional',exact.input.lessonId,false,graded,after),/audio_retirement_expired/);
  assert.equal(await exec("UPDATE grades SET feedback='reviewed after removal' WHERE id='1g'"),1);
  assert.equal(await exec("INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,created_at) VALUES('after','1a','1g','fictional','fictional','other','review',?)",graded),1);
  const pending=memoryDb({through:'0111'});t.after(()=>pending.sqlite.close());
  pending.sqlite.exec(buildRestoreSql(snapshot,{trustedHistorySnapshotSha256:effect.snapshotSha256}));
  assert.throws(()=>pending.sqlite.prepare("UPDATE grades SET score=.75 WHERE id='1g'").run(),/audio_retirement_inflight/);
  assert.equal(pending.sqlite.prepare("SELECT score FROM grades WHERE id='1g'").get().score,.5);
  assert.equal(restored.sqlite.prepare("UPDATE grades SET feedback='restored review' WHERE id='1g'").run().changes,1);
  assert.throws(()=>restored.sqlite.prepare("UPDATE learning_lessons SET completed_at=NULL WHERE id=?").run(exact.input.lessonId),/audio_retirement_expired/);
  assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length,0);
});
