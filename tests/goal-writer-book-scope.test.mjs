import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { day, learner, now, otherLearner } from './fixtures/unified-assignment.mjs';
import { goalWriterCohort, goalWriterForBook } from '../lib/ai-jobs/goal-policy.ts';
import { beginDailyCron } from '../lib/ai-jobs/daily-journal.ts';
import { enqueue, queueDaily } from '../lib/ai-jobs/queue.ts';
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
