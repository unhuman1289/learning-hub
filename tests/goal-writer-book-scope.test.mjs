import { consumeOpenAi } from '../build/openai-queue.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { day, learner, now, otherLearner } from './fixtures/unified-assignment.mjs';
import { goalDailyRolloutActive, goalWriterCohort, goalWriterForBook } from '../lib/ai-jobs/goal-policy.ts';
import { beginDailyCron } from '../lib/ai-jobs/daily-journal.ts';
import { enqueue, queueDaily, recoverDailyFromSnapshot } from '../lib/ai-jobs/queue.ts';
import { splitLegacyDaily } from '../lib/ai-jobs/legacy-daily-sources.ts';
import { goalRequestEligible, requestGoalDailyPlan, usesGoalDailyRequest } from '../lib/ai-jobs/request-daily-plan.ts';
import { createManualPlan } from '../lib/ai-jobs/manual-plan.ts';
import { openNotebook } from '../lib/subjects/service.ts';
import { parseSubjectInput } from '../lib/subjects/policy.ts';

const scopedBook = 'sub_05800000000000000001';
const siblingBook = 'sub_05800000000000000002';
const otherBook = 'sub_05800000000000000003';
const books = [{learnerId: learner, subjectId: scopedBook}];
const config = value => ({GOAL_ASSIGNMENT_WRITER: JSON.stringify(value)});
const scoped = config({fromDay: day, books});
const deadline = new Date('2026-03-30T08:00:00Z');

function setup(t) {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  const user = db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Người thử',?,'learner','active',1)");
  for (const owner of [learner,otherLearner]) user.run(owner,owner+'@example.test');
  const book = db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,created_by,created_at,updated_at,learning_purpose,target_language)
    VALUES(?,?,?,'skill','active','Luyện tiếng Đức và làm bài đọc',?,'t','t','language','de-DE')`);
  for (const [id,owner] of [[scopedBook,learner],[siblingBook,learner],[otherBook,otherLearner]]) book.run(id,owner,id,owner);
  return db;
}

async function mode(db, jobId) {
  return {...db.sqlite.prepare('SELECT assignment_protocol,language_plan FROM ai_jobs WHERE id=?').get(jobId)};
}

test('book switch matches owner and existing book; malformed or mixed configuration cannot broaden it', () => {
  assert.equal(goalWriterForBook(scoped,day,learner,scopedBook),true);
  assert.equal(goalWriterForBook(scoped,day,learner,siblingBook),false);
  assert.equal(goalWriterForBook(scoped,day,otherLearner,scopedBook),false);
  assert.equal(goalWriterForBook(scoped,'2026-03-28',learner,scopedBook),false);
  assert.deepEqual(goalWriterCohort(scoped,day),[]);
  for (const value of [
    {fromDay:day,books,learnerIds:[learner]},
    {fromDay:day,books:null,learnerIds:[learner]},
    {fromDay:day,books:[...books,{learnerId:otherLearner,subjectId:scopedBook}]},
    {fromDay:day,books:[{...books[0],unexpected:true}]},
  ]) {
    assert.equal(goalWriterForBook(config(value),day,learner,scopedBook),false);
    assert.deepEqual(goalWriterCohort(config(value),day),[]);
  }
  const broad = config({fromDay:day,learnerIds:[learner]});
  assert.equal(goalWriterForBook(broad,day,learner,siblingBook),true);
  assert.deepEqual(goalWriterCohort(broad,day),[learner]);
});

test('direct scheduled and recovery paths give Goal only to the scoped existing book',async t=>{
  const db = setup(t);
  await beginDailyCron(db,scoped,now);
  const snapshot = JSON.parse(db.sqlite.prepare('SELECT snapshot FROM daily_cron_runs WHERE learning_day=?').get(day).snapshot);
  assert.equal(snapshot.filter(x=>x.eligible).length,3);
  assert.deepEqual(await queueDaily(db,scoped,now),{subjects:3,failed:0});
  assert.deepEqual(db.sqlite.prepare("SELECT subject_id,assignment_protocol,language_plan FROM ai_jobs WHERE purpose='daily' ORDER BY subject_id").all().map(row=>({...row})),[
    {subject_id:scopedBook,assignment_protocol:1,language_plan:0},
    {subject_id:siblingBook,assignment_protocol:0,language_plan:1},
    {subject_id:otherBook,assignment_protocol:0,language_plan:1},
  ]);
  assert.deepEqual(await queueDaily(db,scoped,now),{subjects:0,failed:0});
  assert.equal(await usesGoalDailyRequest(db,{},learner,scopedBook,day),true);
  assert.equal(await usesGoalDailyRequest(db,{},learner,siblingBook,day),false);
  assert.equal((await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner,subjectId:scopedBook},deadline)).id,null);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE subject_id=?").get(scopedBook).n,1);
});

test('legacy grouped queued job splits into distinct modes by book for the same learner',async t=>{
  const db = setup(t);
  await beginDailyCron(db,scoped,now);
  const parent = await enqueue(db,scoped,{kind:'plan',purpose:'daily',learnerId:learner},now);
  assert.equal(await splitLegacyDaily(db,scoped,db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(parent.id),now),'routed');
  assert.deepEqual(db.sqlite.prepare('SELECT subject_id,assignment_protocol,language_plan FROM ai_jobs WHERE subject_id IS NOT NULL ORDER BY subject_id').all().map(row=>({...row})),[
    {subject_id:scopedBook,assignment_protocol:1,language_plan:0},
    {subject_id:siblingBook,assignment_protocol:0,language_plan:1},
  ]);
});

test('manual day request, adaptive enqueue and UI use exact scope; new books stay in the legacy lane',async t=>{
  const db = setup(t);
  const env = {...scoped,OPENAI_ENABLED:'true'};
  assert.equal(await usesGoalDailyRequest(db,env,learner,scopedBook,day),true);
  assert.equal(await usesGoalDailyRequest(db,env,learner,siblingBook,day),false);
  assert.equal(await usesGoalDailyRequest(db,env,otherLearner,scopedBook,day),false);
  assert.equal(await goalRequestEligible(db,env,learner,scopedBook,day),true);
  assert.equal(await goalRequestEligible(db,env,learner,siblingBook,day),false);
  const requested = await requestGoalDailyPlan(db,env,learner,scopedBook,now);
  assert.deepEqual(await mode(db,requested.id),{assignment_protocol:1,language_plan:0});
  const manual = await createManualPlan(db,env,learner,crypto.randomUUID(),siblingBook,now);
  assert.deepEqual(await mode(db,manual.id),{assignment_protocol:0,language_plan:1});
  for (const [subjectId,protocol] of [[scopedBook,1],[siblingBook,0]]) {
    const next = await enqueue(db,env,{kind:'plan',purpose:'request',learnerId:learner,subjectId,refId:crypto.randomUUID(),adaptiveRequest:true},now);
    assert.deepEqual(await mode(db,next.id),{assignment_protocol:protocol,language_plan:0});
  }
  const newBook = await openNotebook(db,env,learner,learner,parseSubjectInput({title:'Sổ mới',goal:'Đọc tiếng Đức'}),now,{classifyOnOpen:true});
  assert.equal(await usesGoalDailyRequest(db,env,learner,newBook.id,day),false);
  assert.equal(db.sqlite.prepare("SELECT assignment_protocol FROM ai_jobs WHERE subject_id=? AND purpose='initial'").get(newBook.id).assignment_protocol,0);
});

const dailyRollout = {GOAL_ASSIGNMENT_DAILY_FROM_DAY:day,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-only'};
const past = '2026-03-27';

test('daily rollout date is exact, future/malformed dates fail closed, and original book switch is independent',()=>{
  assert.equal(goalDailyRolloutActive(dailyRollout,day),true);
  assert.equal(goalDailyRolloutActive(dailyRollout,past),false);
  assert.equal(goalDailyRolloutActive({},day),false);
  for(const start of ['true','*','2026-02-31','2026-00-15','2026-03-32',' 2026-03-29'])
    assert.equal(goalDailyRolloutActive({GOAL_ASSIGNMENT_DAILY_FROM_DAY:start},day),false);
  assert.equal(goalWriterForBook(dailyRollout,day,learner,scopedBook),false);
  assert.equal(goalWriterForBook({...scoped,...dailyRollout},day,learner,scopedBook),true);
});

test('daily rollout spans profiles, preserves archived, paused and legacy opt-outs and does not enqueue a second job',async t=>{
  const db=setup(t);
  const added=[
    ['sub_05800000000000000004',learner,'archived',null,1,null],
    ['sub_05800000000000000005',learner,'paused',null,1,null],
    ['sub_05800000000000000006',learner,'active','AI',0,null],
    ['sub_05800000000000000007',learner,'active','MTB',1,null],
    ['sub_05800000000000000008',learner,'active',null,1,'explore'],
    ['sub_05800000000000000009','inactive-profile','active',null,1,null],
    ['sub_05800000000000000010',learner,'setup',null,1,null],
  ];
  db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES('inactive-profile','Fixture','inactive@example.test','learner','disabled',1)").run();
  const add=db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,created_by,created_at,updated_at,legacy_track,ai_enabled,system_kind)
    VALUES(?,?,?,'skill',?,'Tính đúng',?,'t','t',?,?,?)`);
  for(const [id,owner,status,legacy,ai,system] of added) add.run(id,owner,id,status,owner,legacy,ai,system);
  await beginDailyCron(db,dailyRollout,now);
  const window=JSON.parse(db.sqlite.prepare('SELECT snapshot FROM daily_cron_runs WHERE learning_day=?').get(day).snapshot);
  const switchOn=[scopedBook,siblingBook,otherBook,added[3][0]].sort();
  assert.deepEqual(window.filter(row=>row.eligible).map(row=>row.subjectId).sort(),switchOn);
  assert.deepEqual(await queueDaily(db,dailyRollout,now),{subjects:4,failed:0});
  assert.deepEqual(await recoverDailyFromSnapshot(db,dailyRollout,now),{subjects:0,failed:0});
  assert.deepEqual(db.sqlite.prepare("SELECT subject_id,assignment_protocol,language_plan FROM ai_jobs WHERE purpose='daily' ORDER BY subject_id").all().map(row=>({...row})),
    switchOn.map(subject_id=>({subject_id,assignment_protocol:1,language_plan:0})));
  assert.equal(await usesGoalDailyRequest(db,dailyRollout,learner,added[2][0],day),false);
  assert.equal(await usesGoalDailyRequest(db,dailyRollout,otherLearner,scopedBook,day),false);
});

test('manual/cron share the same daily receipt and an off switch cannot silently downgrade the daily writer',async t=>{
  const db=setup(t);
  const original=await createManualPlan(db,dailyRollout,learner,crypto.randomUUID(),siblingBook,now,true);
  const same=await requestGoalDailyPlan(db,dailyRollout,learner,siblingBook,now);
  assert.equal(same.id,original.id);
  assert.deepEqual(await mode(db,original.id),{assignment_protocol:1,language_plan:0});
  assert.deepEqual(await queueDaily(db,dailyRollout,now),{subjects:2,failed:0});
  assert.deepEqual(await queueDaily(db,{},deadline),{subjects:0,failed:0});
  assert.equal(await usesGoalDailyRequest(db,{},learner,siblingBook,day),true);
  assert.equal(await goalRequestEligible(db,{},learner,siblingBook,day),false);
  for(const gate of [dailyRollout,{}]){
    const normal=await enqueue(db,gate,{kind:'plan',purpose:'request',learnerId:learner,subjectId:siblingBook,refId:crypto.randomUUID(),adaptiveRequest:true},now);
    assert.deepEqual(await mode(db,normal.id),{assignment_protocol:0,language_plan:0});
  }
  const exact=await enqueue(db,{...dailyRollout,...scoped},{kind:'plan',purpose:'request',learnerId:learner,subjectId:scopedBook,refId:crypto.randomUUID(),adaptiveRequest:true},now);
  assert.deepEqual(await mode(db,exact.id),{assignment_protocol:1,language_plan:0});
  const noFallback=await enqueue(db,dailyRollout,{kind:'plan',purpose:'request',learnerId:learner,subjectId:scopedBook,refId:crypto.randomUUID(),adaptiveRequest:true},now);
  assert.equal(noFallback.id,null);
});

test('a later new notebook retains its opening contract and receives Goal only for a later eligible daily slot',async t=>{
  const db=setup(t);
  const env={...dailyRollout,...scoped};
  const book=await openNotebook(db,env,learner,learner,parseSubjectInput({title:'Sổ mới',goal:'Đọc tiếng Đức'}),now,{classifyOnOpen:true});
  assert.equal(db.sqlite.prepare("SELECT assignment_protocol FROM ai_jobs WHERE subject_id=? AND purpose='initial'").get(book.id).assignment_protocol,0);
  assert.equal(await usesGoalDailyRequest(db,env,learner,book.id,day),false);
  // A finished diagnostic opens the classified book before the next Berlin day.
  const initial=db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND purpose='initial'").get(book.id);
  db.sqlite.prepare("UPDATE ai_jobs SET status='succeeded' WHERE id=?").run(initial.id);
  db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,assigned_date,payload,updated,package_version,slot,kind,completed_at,origin_job_id)
    VALUES('les_first_dailyrollout',?,?,?,'{"title":"Bài đầu"}','t','2','primary','diagnostic',?,?)`)
    .run(learner,book.id,day,now.toISOString(),initial.id);
  db.sqlite.prepare("UPDATE subjects SET status='active',learning_purpose='knowledge' WHERE id=?").run(book.id);
  await queueDaily(db,env,deadline);
  assert.equal(db.sqlite.prepare("SELECT assignment_protocol FROM ai_jobs WHERE subject_id=? AND purpose='daily'").get(book.id).assignment_protocol,1);
});

test('a legacy parent respects the daily-wide rollout, existing jobs and quota',async t=>{
  const db=setup(t);
  await beginDailyCron(db,dailyRollout,now);
  const parent=await enqueue(db,dailyRollout,{kind:'plan',purpose:'daily',learnerId:learner},now);
  await requestGoalDailyPlan(db,dailyRollout,learner,scopedBook,now);
  const raw=()=>db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(parent.id);
  assert.equal(await splitLegacyDaily(db,{...dailyRollout,AI_JOBS_DAILY_CAP:'2'},raw(),now),'capacity');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=?').get(siblingBook).n,0);
  assert.equal(await splitLegacyDaily(db,dailyRollout,raw(),now),'routed');
  assert.deepEqual(db.sqlite.prepare("SELECT subject_id,assignment_protocol,language_plan FROM ai_jobs WHERE subject_id IS NOT NULL ORDER BY subject_id").all().map(row=>({...row})),[
    {subject_id:scopedBook,assignment_protocol:1,language_plan:0},
    {subject_id:siblingBook,assignment_protocol:1,language_plan:0},
  ]);
});

test('daily rollout preserves the old draft, and notebook-only without an opened source does not call the provider',async t=>{
  const db=setup(t);
  db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,assigned_date,payload,updated,package_version,slot,draft,draft_revision)
    VALUES('les_dailyrollout_old',?,?,?,'{"gradingMode":"whole-lesson","title":"Bài đang làm"}','t','3','primary','{"i1":{"answer":"Nháp thử"}}',3)`)
    .run(learner,siblingBook,past);
  const readDraft=()=>({...db.sqlite.prepare("SELECT * FROM learning_lessons WHERE id='les_dailyrollout_old'").get()});
  const before=readDraft();
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(otherBook);
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  await beginDailyCron(db,dailyRollout,now);
  assert.deepEqual(await queueDaily(db,dailyRollout,now),{subjects:2,failed:0});
  const job=db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND purpose='daily'").get(otherBook);
  let acknowledged=false;
  await consumeOpenAi({messages:[{body:{jobId:job.id},ack(){acknowledged=true;},retry(){assert.fail('Source hold is terminal');}}]},
    {...dailyRollout,DB:db},()=>assert.fail('No prompt needed'),()=>assert.fail('No provider call permitted'));
  const check=db.sqlite.prepare("SELECT status,assignment_protocol,outcome,openai_calls FROM ai_jobs WHERE id=?").get(job.id);
  assert.equal(acknowledged,true);
  assert.equal(check.status,'cancelled');
  assert.equal(check.assignment_protocol,1);
  assert.equal(check.openai_calls,0);
  assert.equal(JSON.parse(check.outcome).reason,'notebook_source_hold');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=?').get(siblingBook).n,0);
  assert.deepEqual(readDraft(),before);
});
