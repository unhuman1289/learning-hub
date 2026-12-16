import {test} from 'node:test';
import assert from 'node:assert/strict';
import {memoryDb} from './d1-adapter.mjs';
import {readFileSync} from 'node:fs';
import {recordSharedWeeklyProgress} from '../lib/subjects/shared-profile-progress-weekly.ts';
import {createBackup} from '../lib/backup-store.ts';
import {loadWorker,tick} from './fixtures/weekly-worker.mjs';
import {householdMode} from '../lib/household.ts';
import * as weeklySchedule from '../lib/knowledge/weekly-schedule.mjs';
import {readSharedProfileProgress} from '../lib/subjects/shared-profile-progress.ts';

const now=new Date('2026-12-16T13:00:00Z');
const child='prf_00000000000000000001';
const sibling='prf_00000000000000000002';
const guardian='prf_00000000000000000003';
const outsider='prf_00000000000000000004';
const verified='legacy-owner';
const hidden='legacy-hidden';
const book=n=>'sub_'+String(n).padStart(20,'0');
const actor=(id,role='learner',profileMode=true)=>({id,role,profileMode});
const expected={from:'2026-12-07',through:'2026-12-13',attempts:6,correct:2,partial:1,incorrect:3};
const req=(viewer,query='')=>new Request('https://learn.example.test/api/subject?view=profile-progress'+query,
  {headers:viewer===null?{}:{'X-LH-Profile':viewer}});

function seed(t){
  const db=memoryDb({through:'0097'}),sql=db.sqlite;t.after(()=>sql.close());
  for(const id of [child,sibling,guardian,outsider,verified,hidden]){
    sql.prepare("INSERT INTO user(id,name,email,role,status,updated_at,email_verified) VALUES(?,'PRIVATE_NAME',?,'learner','active',1,?)")
      .run(id,id.startsWith('prf_')?'profile+'+id+'@local.invalid':id+'@example.test',Number(!id.startsWith('prf_')));
  }
  sql.exec("INSERT INTO learner_settings(user_id,updated,role) VALUES('legacy-owner','t','adult')");
  sql.exec("INSERT INTO speaking_profile_verifications(learner_id,account_id,generation,verified_at) VALUES('legacy-owner','legacy-owner',1,1)");
  sql.prepare("INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,'t')").run(guardian,child,guardian);
  for(const [n,id] of [[1,child],[2,sibling],[3,child],[4,verified],[5,hidden]]){
    sql.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,source_scope,created_by,created_at,updated_at,profile_text,profile_private_layout)
      VALUES(?,?,?,'ordinary intent','skill','active','notebook',?,'t','t','PRIVATE_DRAFT',1)`).run(book(n),id,'PRIVATE_BOOK_'+n,id);
  }
  function evidence(n,who,i,{day=i%2?'2026-12-12':'2026-12-11',support='none',context='lesson',answer='PRIVATE_ANSWER',done=true,disputed=false,
      attemptNo=1,late=false}={}){
    const stamp=day+'T12:00:00.000Z',scored=late?'2026-12-17T00:00:00Z':stamp,id='fixture-'+n+'-'+i;
    sql.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,completed_at,updated,slot,kind,package_version)
      VALUES(?,?,?,'{}',?,?,?,'extra','review','3')`).run(id,who,book(n),day,done?stamp:null,stamp);
    sql.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,payload,created_at)
      VALUES(?,'i1',?,?,'independent','recognize','short','[]',1,0,'h','{}',?)`).run(id,who,book(n),stamp);
    sql.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,graded_at)
      VALUES(?,?,?,'whole-lesson',?,'hash','graded',?,?)`).run(id+'s',who,id,id+'s',stamp,scored);
    sql.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,
      context,status,current_grade_id,day,created_at) VALUES(?,?,?,?,'i1',?,'[]','recognize',?,?,?,?,'graded',?,?,?)`)
      .run(id+'a',id+'s',who,id,book(n),attemptNo,answer,support,context,id+'g',day,stamp);
    sql.prepare("INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at) VALUES(?,?,'auto',?,0,'PRIVATE_FEEDBACK',?)")
      .run(id+'g',id+'a',i<2?'correct':i===2?'partial':'incorrect',scored);
    if(disputed)sql.prepare("INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,status,created_at) VALUES(?,?,?,?,?,'other','PRIVATE_DISPUTE','open',?)")
      .run(id+'d',id+'a',id+'g',who,who,stamp);
  }
  const read=(who,request,id=book(1),currentAuth,useReceipt=false)=>readSharedProfileProgress(db,who,request,id,' legacy-owner ',now,currentAuth,useReceipt);
  return {db,sql,evidence,read};
}
test('real local counts use only same-book finalized first attempts, never send draft, change grades or invent missing data',async t=>{
  const {sql,evidence,read}=seed(t);
  for(let i=0;i<6;i++)evidence(1,child,i);
  [ {answer:''},{done:false},{disputed:true},{support:'solution'},{context:'review'},{day:'2026-12-15'},{late:true},{attemptNo:2} ]
    .forEach((patch,i)=>evidence(1,child,i+10,patch));
  for(let i=0;i<5;i++){evidence(3,child,i);evidence(2,sibling,i);}
  const before=sql.prepare('SELECT total_changes() n').get().n;
  const local=await read(actor(child),req(child));
  assert.deepEqual(local,{status:200,recent:expected});
  assert.doesNotMatch(JSON.stringify(local),/PRIVATE_|goal|grade|feedback|name/);
  assert.deepEqual(await read(actor(child),req(child),book(3)),{status:200,recent:null});
  assert.deepEqual(await read(actor(sibling),req(sibling),book(2)),{status:200,recent:null});
  assert.equal(sql.prepare('SELECT total_changes() n').get().n,before);
});

test('missing/stale actor, mismatched books, other profile and generic household manager cannot get counts',async t=>{
  const {read}=seed(t);
  for(const header of [null,sibling])assert.deepEqual(await read(actor(child),req(header)),{status:403});
  for(const who of [actor(child,'admin'),actor(child,'learner',false),actor(guardian,'admin'),actor(outsider)])
    assert.deepEqual(await read(who,req(who.id,'&learner='+child)),{status:404});
  assert.deepEqual(await read(actor(child),req(child),book(2)),{status:404});
  assert.deepEqual(await read(actor(child),req(child,'&learner='+child)),{status:404});
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+child+'&learner='+sibling)),{status:404});
  assert.deepEqual(await read(actor(verified),req(verified),book(2),async()=>true),{status:404});
  assert.deepEqual(await read(actor(hidden),req(hidden),book(5)),{status:404});
});

test('explicit guardian is limited to the exact active child/book and removal immediately stops the read',async t=>{
  const {sql,evidence,read}=seed(t);
  for(let i=0;i<6;i++)evidence(1,child,i);
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+child)),{status:200,recent:expected});
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+sibling),book(2)),{status:404});
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+child),book(2)),{status:404});
  sql.prepare('DELETE FROM guardians WHERE guardian_id=? AND learner_id=?').run(guardian,child);
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+child)),{status:404});
  sql.prepare("UPDATE user SET status='disabled' WHERE id=?").run(child);
  assert.deepEqual(await read(actor(child),req(child)),{status:404});
});


test('same-account learner sees local progress as picker only; current private owner keeps the protected editor view',async t=>{
  const {evidence,read}=seed(t);
  for(let i=0;i<6;i++)evidence(4,verified,i);
  assert.deepEqual(await read(actor(verified),req(verified),book(4),async()=>false),{status:200,recent:expected});
  assert.deepEqual(await read(actor(verified),req(verified),book(4),async()=>true),{status:200,recent:null});
  assert.deepEqual(await read(actor(verified,'admin'),req(verified),book(4),async()=>false),{status:404});
});

const snapshotWeek=new Date('2026-12-20T03:10:00.000Z');
function snapshotFlags(when=snapshotWeek){
  return {enabled:true,sharedHousehold:true,householdLegacyIds:' legacy-owner ',clock:()=>when};
}
function receiptMigration(db){
  db.sqlite.exec(readFileSync(new URL('../drizzle/0099_shared_profile_weekly_progress.sql',import.meta.url),'utf8'));
}

test('weekly snapshot is default-off, writes one latest receipt and cannot export or show stale assessed results',async t=>{
  const {db,sql,evidence,read}=seed(t);
  for(let i=0;i<6;i++)evidence(1,child,i);
  receiptMigration(db);
  const old=sql.prepare('SELECT * FROM subjects WHERE id=?').get(book(1));
  assert.deepEqual(await recordSharedWeeklyProgress(db,snapshotWeek,{...snapshotFlags(),enabled:false}),{checked:0,recorded:0});
  assert.deepEqual(await recordSharedWeeklyProgress(db,snapshotWeek,{...snapshotFlags(),sharedHousehold:false}),{checked:0,recorded:0});
  assert.deepEqual(await recordSharedWeeklyProgress(db,snapshotWeek,snapshotFlags(new Date('2026-12-20T03:20:00.000Z'))),{checked:0,recorded:0});
  const run=await recordSharedWeeklyProgress(db,snapshotWeek,snapshotFlags());
  assert.deepEqual(run,{checked:4,recorded:1});
  assert.deepEqual(await recordSharedWeeklyProgress(db,snapshotWeek,snapshotFlags()),{checked:0,recorded:0});
  assert.deepEqual(await read(actor(child),req(child),book(1),undefined,true),{status:200,recent:{...expected,recorded:true}});
  assert.deepEqual(await read(actor(child),req(child)),{status:200,recent:expected});
  assert.deepEqual(await read(actor(outsider),req(outsider,'&learner='+child),book(1),undefined,true),{status:404});
  assert.deepEqual(await read(actor(child),req(child),book(3),undefined,true),{status:200,recent:null});
  const tally=sql.prepare('SELECT * FROM shared_profile_weekly_progress WHERE subject_id=?').get(book(1));
  assert.deepEqual({...tally},{subject_id:book(1),learner_id:child,week_from:expected.from,week_through:expected.through,subject_revision:old.revision,
    checked_at:snapshotWeek.toISOString(),attempts:6,study_days:2,correct:2,partial:1,incorrect:3});
  const backup=await createBackup(db,'synthetic',snapshotWeek);
  assert.equal(backup.tables.shared_profile_weekly_progress,undefined);
  assert.doesNotMatch(JSON.stringify(backup),/shared_profile_weekly_progress|subject_revision/);
  assert.deepEqual(sql.prepare('SELECT * FROM subjects WHERE id=?').get(book(1)),old);
  sql.prepare("INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,status,created_at) VALUES('later','fixture-1-0a','fixture-1-0g',?,?,'other','still local','open',?)")
    .run(child,child,'2026-12-19T13:00:00Z');
  assert.deepEqual(await read(actor(child),req(child),book(1),undefined,true),{status:200,recent:null});
  const next=new Date('2026-12-27T03:10:00.000Z');
  assert.deepEqual(await recordSharedWeeklyProgress(db,next,snapshotFlags(next)),{checked:4,recorded:0});
  assert.equal(sql.prepare('SELECT count(*) n FROM shared_profile_weekly_progress').get().n,4);
  assert.equal(sql.prepare('SELECT attempts FROM shared_profile_weekly_progress WHERE subject_id=?').get(book(1)).attempts,null);
});

test('native Workerd migration and atomic weekly rollup persist only finalized structured counts',async t=>{
  const {sql,db,evidence}=seed(t);
  for(let i=0;i<6;i++)evidence(1,child,i);
  evidence(1,child,10,{disputed:true});
  receiptMigration(db);
  const {Miniflare}=await import('miniflare');
  const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'shared-profile-progress-fixture'},compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat'],
    outboundService:()=>{throw new Error('Unexpected outbound request');}});
  t.after(()=>mf.dispose());
  const native=await mf.getD1Database('DB');
  const defs=sql.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await native.batch(defs.map(entry=>native.prepare(entry.sql)));
  for(const tbl of ['user','learner_settings','speaking_profile_verifications','subjects','learning_lessons','lesson_items','submissions','attempts','grades','disputes']){
    const rows=sql.prepare('SELECT * FROM "'+tbl+'"').all();
    if(rows.length)await native.batch(rows.map(row=>native.prepare('INSERT INTO "'+tbl+'"('+
      Object.keys(row).map(x=>'"'+x+'"').join(',')+') VALUES('+Object.keys(row).map(()=>'?').join(',')+')').bind(...Object.values(row))));
  }
  assert.deepEqual(await recordSharedWeeklyProgress(native,snapshotWeek,snapshotFlags()),{checked:4,recorded:1});
  const after=await readSharedProfileProgress(native,actor(child),req(child),book(1),' legacy-owner ',snapshotWeek,undefined,true);
  assert.deepEqual(after,{status:200,recent:{...expected,recorded:true}});
});


test('actual scheduled worker requires exact flag, household and Sunday window to create receipts',async t=>{
  const {db,sql,evidence}=seed(t);
  for(let i=0;i<6;i++)evidence(1,child,i);
  receiptMigration(db);
  const called=[];
  const worker=await loadWorker({runWeeklyKnowledgeMaintenance:async()=>({status:'verified'})},weeklySchedule,{
    '../lib/household':{householdMode},
    '../lib/subjects/shared-profile-progress-weekly':{recordSharedWeeklyProgress(...args){
      called.push(args[1].toISOString());
      return recordSharedWeeklyProgress(args[0],args[1],{...args[2],clock:()=>args[1]});
    }},
  });
  const stamp=snapshotWeek.toISOString();
  await tick(worker,db,stamp,'*/5 * * * *',{HOUSEHOLD_GATE:'passphrase'});
  await tick(worker,db,stamp,'*/5 * * * *',{HOUSEHOLD_GATE:'passphrase',NOTEBOOK_SHARED_PROFILE_SNAPSHOT:'true'});
  await tick(worker,db,stamp,'*/5 * * * *',{NOTEBOOK_SHARED_PROFILE_SNAPSHOT:'1'});
  await tick(worker,db,'2026-12-20T03:05:00Z','*/5 * * * *',{HOUSEHOLD_GATE:'passphrase',NOTEBOOK_SHARED_PROFILE_SNAPSHOT:'1'});
  assert.deepEqual(called,[]);
  assert.equal(sql.prepare('SELECT count(*) n FROM shared_profile_weekly_progress').get().n,0);
  await tick(worker,db,stamp,'*/5 * * * *',{HOUSEHOLD_GATE:'passphrase',NOTEBOOK_SHARED_PROFILE_SNAPSHOT:'1'});
  assert.deepEqual(called,[stamp]);
  assert.equal(sql.prepare('SELECT attempts FROM shared_profile_weekly_progress WHERE subject_id=?').get(book(1)).attempts,6);
});
