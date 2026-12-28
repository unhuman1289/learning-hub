import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { memoryDb } from './d1-adapter.mjs';
import { assertPlaybackWindow, assertHistoryOnly } from './fixtures/verify-playback-window.mjs';
import { insertLessonV2, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { completeLesson, recordListeningPlay } from '../lib/lesson-v2/actions.ts';
import { parseSubmission, submitLesson, readLessonSubmissions } from '../lib/evidence/submit.ts';
import { pcmWav } from '../lib/audio/wav.ts';
import { playAudio } from '../lib/audio/playback.ts';
import { playbackWindow } from '../lib/audio/playback-window.ts';
import { claimScopedAudioWrite } from '../lib/audio/scoped-write-claim.ts';
import { createBackup } from '../lib/backup-store.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';

const learner='synthetic-reader', subject='sub_aa000000000000000001', lesson='les_aa000000000000000001';
const job='synthetic-plan', hour=3600000, week=168*hour;
const spring='2026-03-25T10:00:00.000Z', autumn='2026-10-21T10:00:00.000Z';
const [f,m]=['a'.repeat(64),'b'.repeat(64)];
const original = JSON.parse(readFileSync(new URL('../fixtures/contracts/lesson-v2/deutsch-modalverb.json',import.meta.url)));
// Only the long-answer recovery drill needs full synthetic WAV objects.
function fixtureTone(frequency){
  const samples=new Uint8Array(2*28800),view=new DataView(samples.buffer);
  for(let i=0;i<28800;i++)view.setInt16(i*2,Math.round(640*Math.sin(i*2*Math.PI*frequency/24000)),true);
  return new Uint8Array(pcmWav([samples]));
}
const options = {through:'0113'};
async function setup(t,{stamp=spring,scoped=false,retry=false,long=false,complete=true}={}){
  const db=memoryDb(options), at=new Date(stamp), day=stamp.slice(0,10);
  const run=(sql,...args)=>db.sqlite.prepare(sql).run(...args);
  t.after(()=>db.sqlite.close());
  run("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo','reader@example.test','learner','active',1)",learner);
  run("INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES(?,?,'Demo','skill','active',?,?,?)",
    subject,learner,learner,stamp,stamp);
  run("INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at) VALUES('sk_audio',?,?,'audio','Nghe','active','user',?,?)",
    subject,learner,stamp,stamp);
  run(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,assignment_protocol)
    VALUES(?,'plan','daily','scheduled',?,?,?,30,'succeeded',?,?,?,?,?)`,job,learner,subject,day,job,stamp,stamp,stamp,0);
  const files=new Map(), key=hash=>'audio/'+(scoped?lesson+'/':'')+hash+(long?'.wav':'.m4a');
  for(const hash of [f,m]){
    const bytes=long?fixtureTone(hash===f?310:400):Uint8Array.of(1,2,3,4,5,6,7,hash===f?8:9), version='v1-'+hash[0];
    const digest=createHash('sha256').update(bytes).digest('hex');
    files.set(key(hash),{key:key(hash),version,bytes,size:bytes.length});
    if(scoped)assert(await claimScopedAudioWrite(db,{hash,lessonId:lesson,jobId:job,key:key(hash),at}));
    run(`INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      VALUES(?,'de-DE',0.8,'[]',1200,?,?,?,?)`,hash,bytes.length,key(hash),job,stamp);
    if(scoped){
      run('INSERT INTO audio_asset_digests VALUES(?,?)',hash,digest);
      run('INSERT INTO scoped_audio_versions VALUES(?,?,?,?,?,?,?,?)',hash,lesson,key(hash),version,digest,bytes.length,hash===f?'f':'m',job);
    }
  }
  const bucket={
    async get(path,{range}={}){
      const o=files.get(path);
      if(!o)return null;
      const body=range?o.bytes.slice(range.offset,range.offset+range.length):o.bytes;
      return {...o,body:new Blob([body]).stream()};
    },
    async head(path){return files.get(path)??null;},
  };
  const audio={lang:'de-DE',rate:0.8,maxPlays:2,transcript:'after_answer',lines:[{speaker:'a',text:'Wir gehen nach Hause.'}],
    hashF:f,hashM:m,durationMs:1200};
  const items = ['i1','i2','i3'].map((id,index)=>({
    id,input:'short',activity:'recall',difficulty:1,skills:['sk_audio'],attachment:'none',prompt:'Từ nào chỉ nhà? '+id,
    key:{type:'text',accepted:['Haus'],caseSensitive:true},solution:'Haus',hints:['Nhớ viết hoa.'],...(index===0?{audio}:{}),
  }));
  if(long){
    items[0].input='long';
    items[0].prompt='Viết lại ý chính và lý do.';
    delete items[0].key;
    items[0].rubric=[{criterion:'Đúng ý',points:1},{criterion:'Rõ ràng',points:1}];
  }
  const payload = {...original,contract:'lesson-package/3',knowledge:[],items,
    targetSkills:['sk_audio'],reasonRefs:['sk_audio'],stages:[{stage:'independent',itemIds:items.map(item=>item.id)}]};
  const issue=async (id,assigned)=>{
    await insertLessonV2(db,{id,learnerId:learner,subjectId:subject,day:assigned,lesson:payload,originJobId:job,now:at});
    run("UPDATE lesson_items SET stimulus='audio',audio_hash_f=?,audio_hash_m=? WHERE lesson_id=? AND item_id='i1'",f,m,id);
  };
  await issue(lesson,day);
  await recordListeningPlay(db,learner,lesson,'i1',false,at);
  const submit=async (revision,value,time)=>{
    db.setSqlClock(time);
    return submitLesson(db,learner,lesson,parseSubmission({clientSubmissionId:randomUUID(),draftRevision:revision,
      answers:{i1:{answer:value}}}),time);
  };
  const first=await submit(0,long?'Wir gehen nach Hause. '.repeat(60):'Häuser',at);
  const latest=new Date(+at+(retry?4*hour:0));
  const saved=retry?await submit(1,'Haus',latest):first;
  const cutoff=new Date(+latest+week), completedAt=new Date(+latest+2*hour);
  if(complete)await completeLesson(db,learner,lesson,true,(await readLessonV2(db,learner,lesson)).updated,completedAt);
  const play=(when,headers={},scope=lesson,storage=bucket,who={id:learner})=>{
    const url='https://fixture.test/api/audio/'+f+(scope?'?lesson='+scope:'');
    return playAudio(db,storage,who,new Request(url,{headers}),f,typeof when==='function'?when:()=>when);
  };
  return {db,run,bucket,files,key: key(f),issue,play,at,latest,cutoff,completedAt,first,saved};
}

for (const stamp of [spring,autumn]) test('legacy 168 elapsed hours cross Berlin clock change '+stamp,async t=>{
  const {db,bucket,play,at,cutoff,completedAt}=await setup(t,{stamp});
  assert.equal(+cutoff-+at,604800000);
  await assertPlaybackWindow(db,bucket,learner,lesson,[f,m],cutoff);
  const before=new Date(+cutoff-1);
  for(const [request,status,count] of [[{},200,8],[{Range:'bytes=-2'},206,2],[{Range:'bytes=5-'},206,3],
      [{Range:'bytes=0-1','If-Range':'"other"'},200,8],[{Range:'bytes=10-'},416,0],[{'If-None-Match':'"'+f+'"'},200,8]]){
    const res=await play(before,request);
    assert.equal(res.status,status);
    assert.equal((await res.arrayBuffer()).byteLength,count);
    assert.equal(res.headers.get('Cache-Control'),'private, no-store');
    await assert.rejects(play(cutoff,request),{status:404});
  }
  await assert.rejects(completeLesson(db,learner,lesson,false,completedAt.toISOString(),cutoff),/audio_retirement_expired/);
});

test('one verified retry moves both voices once, grading and the completion time do not renew them',async t=>{
  const {db,bucket,at,latest,run,cutoff,first,saved}=await setup(t,{retry:true,scoped:true});
  assert.equal(saved.attempts[0].retry_of,first.attempts[0].id);
  const later=new Date(+latest+160*hour).toISOString();
  run('UPDATE grades SET created_at=? WHERE attempt_id=?',later,saved.attempts[0].id);
  run('UPDATE submissions SET graded_at=? WHERE id=?',later,saved.id);
  assert.deepEqual(await playbackWindow(db,learner,lesson,new Date(+at+week)),{expiresAt:cutoff.toISOString()});
  await assertPlaybackWindow(db,bucket,learner,lesson,[f,m],cutoff);
  assert.equal((await readLessonSubmissions(db,learner,lesson)).length,2);
});

test('long written answer and listening history survive late manual feedback and a full synthetic restore',async t=>{
  const {db,bucket,files,run,at,cutoff,saved}=await setup(t,{long:true});
  const attempt=saved.attempts[0];
  assert(attempt.answer.length>1000);
  await assertHistoryOnly(db,learner,lesson,[f,m],cutoff);
  const stamp=new Date(+at+week+hour).toISOString();
  run(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,correction,created_at)
    VALUES('written-grade',?,'guardian','partial',.5,'Còn thiếu lý do.','Nêu thêm lý do.',?)`,attempt.id,stamp);
  run("UPDATE attempts SET status='graded',current_grade_id='written-grade' WHERE id=?",attempt.id);
  run("UPDATE submissions SET status='graded',graded_at=? WHERE id=?",stamp,saved.id);
  run(`INSERT INTO error_patterns(id,learner_id,subject_id,skill_id,label,label_norm,category,confidence,status,occurrences,days_seen,
    example_attempt_ids,first_seen_at,last_seen_at) VALUES('e1',?,?,'sk_audio','Thiếu ý','thiếu ý','knowledge','confirmed','open',1,1,?,?,?)`,
    learner,subject,JSON.stringify([attempt.id]),stamp,stamp);
  await assertPlaybackWindow(db,bucket,learner,lesson,[f,m],cutoff);
  const snapshot=await createBackup(db,learner,new Date(stamp));
  const restored=memoryDb(options);t.after(()=>restored.sqlite.close());
  const recovery=buildRestoreSql(snapshot);
  restored.sqlite.exec(recovery);
  for (const table of ['submissions','attempts','grades','error_patterns','lesson_items','skills','audio_assets']){
    const read=source=>source.sqlite.prepare('SELECT * FROM '+table+' ORDER BY rowid').all();
    assert.deepEqual(read(restored),read(db),table);
  }
  assert.equal(restored.sqlite.prepare('SELECT answer FROM attempts').get().answer,attempt.answer);
  assert.deepEqual(await readLessonSubmissions(restored,learner,lesson),await readLessonSubmissions(db,learner,lesson));
  await assertHistoryOnly(restored,learner,lesson,[f,m],new Date(stamp),{kind:'long-written',sql:recovery,objects:files});
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('shared legacy references respect the named lesson, reader and independent open assignment',async t=>{
  const {cutoff,play,bucket,issue}=await setup(t);
  const sibling='les_bb000000000000000002';
  await issue(sibling,'2026-03-26');
  for(const scope of [lesson,'',sibling]) assert.equal((await play(new Date(+cutoff-1),{},scope)).status,200);
  for(const scope of [lesson,'',sibling+'&lesson='+lesson,'unknown']){
    await assert.rejects(play(cutoff,{},scope),{status:404});
  }
  await assert.rejects(play(cutoff,{},sibling,bucket,{id:'stranger'}),{status:404});
  await assert.rejects(play(cutoff,{},lesson,bucket,{id:'manager',role:'admin'}),{status:404});
  const valid=await play(cutoff,{Range:'bytes=1-2'},sibling);
  assert.equal(valid.status,206);
  assert.deepEqual([...new Uint8Array(await valid.arrayBuffer())],[2,3]);
});

test('shared completed references retain bare playback until the earliest deadline and named playback independently',async t=>{
  const {db,cutoff,play,issue,at}=await setup(t);
  const sibling='les_bb000000000000000002',later=new Date(+at+24*hour);
  await issue(sibling,'2026-03-26');
  db.setSqlClock(later);
  await submitLesson(db,learner,sibling,parseSubmission({clientSubmissionId:randomUUID(),draftRevision:0,
    answers:{i1:{answer:'Haus'}}}),later);
  await completeLesson(db,learner,sibling,true,(await readLessonV2(db,learner,sibling)).updated,new Date(+later+hour));
  for (const scope of [lesson,'',sibling]) assert.equal((await play(new Date(+cutoff-1),{},scope)).status,200);
  for (const scope of [lesson,'']) await assert.rejects(play(cutoff,{},scope),{status:404});
  assert.equal((await play(cutoff,{},sibling)).status,200);
  await assert.rejects(play(new Date(+cutoff+24*hour),{},sibling),{status:404});
});

test('release Worker preserves scheduled backups and cannot dispatch any listening retirement',()=>{
  const worker=readFileSync(new URL('../build/worker.ts',import.meta.url),'utf8');
  assert.match(worker,/ctx\.waitUntil\(createStoredBackup\(db,bucket/);
  assert.doesNotMatch(worker,/scoped-retirement|staging-retirement|runScopedR2Retirement|runStagingRetirementCanary|LEARN_SCOPED_AUDIO_RETIREMENT|STAGING_AUDIO_RETIREMENT_QA/);
});

test('open and timely reopened assignments do not lose their working audio. Reclosing never shifts the submission timestamp',async t=>{
  const {db,play,cutoff,completedAt}=await setup(t,{scoped:true});
  const undo=new Date(+completedAt+hour);
  const opened=await completeLesson(db,learner,lesson,false,completedAt.toISOString(),undo);
  assert.equal(opened.completedAt,null);
  assert.equal((await play(cutoff)).status,200);
  await completeLesson(db,learner,lesson,true,opened.updated,cutoff);
  await assert.rejects(play(cutoff),{status:404});
});

test('crossing the deadline or changing generation during GET cancels the stream without returning bytes',async t=>{
  const {bucket,play,files,key,cutoff}=await setup(t,{scoped:true});
  for(const generation of [false,true]){
    let cancelled=false,when=new Date(+cutoff-1);
    const storage={...bucket,async get(path){
      const snapshot=await bucket.head(path);
      if(generation)files.set(key,{...snapshot,version:'v2-same-bytes'});
      else when=cutoff;
      return {...snapshot,body:new ReadableStream({cancel(){cancelled=true;}})};
    }};
    await assert.rejects(play(()=>when,{Range:'bytes=0-2'},lesson,storage),{status:404});
    assert.equal(cancelled,true);
    assert(files.has(key));
  }
});

test('a clock crossing during the final D1 check cannot return audio after the deadline',async t=>{
  const {db,bucket,play,cutoff}=await setup(t);
  const prepare=db.prepare;
  let now=new Date(+cutoff-1),reads=0;
  db.prepare=sql=>{
    const statement=prepare(sql);
    if(sql.includes('AS stopped')){
      const read=statement.first;
      statement.first=async ()=>{
        const row=await read();
        if(++reads===2)now=cutoff;
        return row;
      };
    }
    return statement;
  };
  await assert.rejects(play(()=>now,{},lesson,bucket),{status:404});
  assert.equal(reads,2);
});

test('completed work without a verifiable receipt is unavailable',async t=>{
  const {db,run,cutoff,play}=await setup(t,{scoped:true});
  // Add a completed lesson that shares the prompt but has no submission.
  const unverified='les_dd000000000000000004';
  run(`INSERT INTO learning_lessons(id,user_id,payload,assigned_date,updated,subject_id,package_version,completed_at)
      VALUES(?,?,'{}','2026-03-26',?,?,'3',?)`,unverified,learner,spring,subject,spring);
  run(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,
    auto_gradable,prompt_hash,payload,created_at,stimulus,audio_hash_f)
    VALUES(?,'i1',?,?,'guided','recall','short','[]',1,1,'fixture','{}',?,'audio',?)`,unverified,learner,subject,spring,f);
  assert.deepEqual(await playbackWindow(db,learner,unverified,cutoff),{unavailable:'unverified'});
  await assert.rejects(play(cutoff,{},unverified),{status:404});
});

test('unverified chronology, wrong ownership and empty submission cannot mint playback',async t=>{
  const {db,run,cutoff,play,first,saved}=await setup(t,{scoped:true,retry:true});
  const at=new Date(+cutoff-1);
  const latest=saved.attempts[0].id;
  for (const [label,sql,...params] of [
    ['noncanonical clock',"UPDATE learning_lessons SET completed_at='2026-03-26T14:00:00Z'"],
    ['impossible date',"UPDATE learning_lessons SET completed_at='2026-02-31T14:00:00.000Z'"],
    ['wrong learner',"UPDATE submissions SET learner_id='unknown' WHERE id=?",saved.id],
    ['altered attempt time','UPDATE attempts SET created_at=? WHERE id=?',spring,latest],
    ['missing retry parent','UPDATE attempts SET retry_of=NULL WHERE id=?',latest],
    ['out-of-order attempt','UPDATE attempts SET attempt_no=3 WHERE id=?',latest],
    ['wrong item owner',"UPDATE lesson_items SET learner_id='other' WHERE lesson_id=? AND item_id='i1'",lesson],
    ['submission after completion','UPDATE learning_lessons SET completed_at=?',spring],
    ['extra empty submission',`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,graded_at)
      VALUES('empty',?,?,'whole-lesson','empty','x','graded',?,?)`,learner,lesson,spring,spring],
    ['wrong attempt scope',"UPDATE attempts SET learner_id='other' WHERE id=?",first.attempts[0].id],
  ]){
    db.sqlite.exec('SAVEPOINT mutation');
    assert.equal(run(sql,...params).changes,1,label);
    assert.deepEqual(await playbackWindow(db,learner,lesson,at),{unavailable:'unverified'},label);
    await assert.rejects(play(at),{status:404},label);
    db.sqlite.exec('ROLLBACK TO mutation; RELEASE mutation');
  }
});

test('grade, dispute and job holds retain the object without renewing a completed review window',async t=>{
  const {db,run,cutoff,play,first,saved,files,key}=await setup(t,{scoped:true,retry:true});
  const grade=db.sqlite.prepare('SELECT current_grade_id AS id FROM attempts WHERE id=?').get(first.attempts[0].id).id;
  for (const [label,sql,...params] of [
    ['pending grade',"UPDATE submissions SET status='grading' WHERE id=?",first.id],
    ['failed grade',"UPDATE submissions SET status='failed' WHERE id=?",saved.id],
    ['deferred grade',"UPDATE submissions SET status='deferred' WHERE id=?",saved.id],
    ['pending attempt',"UPDATE attempts SET status='pending' WHERE id=?",saved.attempts[0].id],
    ['disputed attempt',"UPDATE attempts SET status='disputed' WHERE id=?",first.attempts[0].id],
    ['void attempt',"UPDATE attempts SET status='void' WHERE id=?",first.attempts[0].id],
    ['missing grade','UPDATE attempts SET current_grade_id=NULL WHERE id=?',first.attempts[0].id],
    ['ungradable result',"UPDATE grades SET result='ungradable' WHERE id=?",grade],
    ['duplicate active grade',`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
      VALUES('second',?,'auto','correct',1,'Other',?)`,first.attempts[0].id,spring],
    ['older open dispute',`INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,created_at)
      VALUES('challenge',?,?,?,?,'other','Review',?)`,first.attempts[0].id,grade,learner,learner,spring],
    ['grade before answer',"UPDATE grades SET created_at='2026-03-24T10:00:00.000Z' WHERE id=?",grade],
    ['future finalization','UPDATE submissions SET graded_at=? WHERE id=?',new Date(+cutoff+1).toISOString(),saved.id],
    ['unsuccessful origin',"UPDATE ai_jobs SET status='failed' WHERE id=?",job],
  ]){
    db.sqlite.exec('SAVEPOINT mutation');
    assert.equal(run(sql,...params).changes,1,label);
    await assert.rejects(play(cutoff),{status:404},label);
    assert(files.has(key),label);
    db.sqlite.exec('ROLLBACK TO mutation; RELEASE mutation');
  }
  run(`INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,created_at,status,resolved_at,resolved_by)
    VALUES('kept',?,?,?,?,'other','Review',?,'closed',?,'demo-guardian')`,
    first.attempts[0].id,grade,learner,learner,spring,new Date(+cutoff-1).toISOString());
  await assert.rejects(play(cutoff),{status:404});
});
