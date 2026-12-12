// Owner pilot: the default-off, AI-free first Speak exercise for the exact book, checked against both daily writers
// (Goal and the legacy language planner). Synthetic data only; no provider, e-mail or network.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {grantConsentRow} from './speaking-owner-consent-fixture.mjs';
import {memoryDb} from './d1-adapter.mjs';
import {queueDaily} from '../lib/ai-jobs/queue.ts';
import {leaseJobs,readJob} from '../lib/ai-jobs/lease.ts';
import {goalDailyEligible} from '../lib/ai-jobs/goal-policy.ts';
import {readLanguageCoverage} from '../lib/ai-jobs/language-coverage.ts';
import {firstSpeakIds,seedOwnerFirstSpeak} from '../lib/speaking/first-speak.ts';
import {serverSpeakingActivity,speakingAssessment} from '../lib/speaking/contracts.ts';
import {readOpenSpeakingAssignments} from '../lib/lesson-v2/language-assignments.ts';

const owner='usr_owner_synthetic';
const book='sub_aaaaaaaaaaaaaaaaaaaa';
const otherBook='sub_bbbbbbbbbbbbbbbbbbbb';
const now=new Date('2026-03-29T08:00:00Z');
const day='2026-03-29';
const pilot={
  HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:owner,PROFILE_COOKIE_SECRET:'s'.repeat(40),
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-shared-fixture',SPEAKING_ENABLED:'false',SPEAKING_ROOM:{},
  SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_PROFILE_ID:owner,SPEAKING_OWNER_ACCOUNT_ID:owner,SPEAKING_OWNER_SUBJECT_ID:book,
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'2',
};
const on={...pilot,SPEAKING_OWNER_FIRST_SPEAK:book};
const goal={GOAL_ASSIGNMENT_WRITER:JSON.stringify({fromDay:'2026-03-01',books:[{learnerId:owner,subjectId:book}]})};
const client={id:'test-runner',scopes:['jobs:plan'],purposes:['daily'],triggers:['scheduled'],learnerIds:[owner]};
const capability={kinds:['plan'],max:1,capabilities:['lesson-v3','adaptive-plan','language-plan-v1','language-scenario-v1'],
  runner:{name:'synthetic',version:'1',model:'none'}};

async function setup(t,{second=false}={}) {
  const db=memoryDb({through:'0055'});
  t.after(()=>db.sqlite.close());
  db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,'Synthetic owner','owner@example.test',1,'admin','active',1)").run(owner);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(owner);
  const subject=db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,?,'skill','active','language','de-DE',?,'t','t')`);
  subject.run(book,owner,'Deutsch',owner);
  if (second) subject.run(otherBook,owner,'Deutsch 2',owner);
  await grantConsentRow(db,{profile:owner,account:owner,subject:book,project:pilot.SPEAKING_OWNER_OPENAI_PROJECT});
  return db;
}
const rows=db=>({
  jobs:db.sqlite.prepare('SELECT * FROM ai_jobs ORDER BY id').all(),
  speak:db.sqlite.prepare("SELECT * FROM language_assignments WHERE skill='speak' ORDER BY id").all(),
  lessons:db.sqlite.prepare('SELECT * FROM learning_lessons ORDER BY id').all(),
});
// A single primary from an earlier day, still open: the Goal writer is not eligible today.
const openPrimary=(db,completedAt=null)=>db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,assigned_date,payload,updated,package_version,slot,kind,completed_at)
  VALUES('les_open_primary',?,?,'2026-03-28','{"title":"Bài hôm qua"}','t','3','primary','new',?)`).run(owner,book,completedAt);

test('off unless the flag names the exact pilot book; nothing is written',async t=>{
  const db=await setup(t,{second:true});
  for (const env of [pilot,{...pilot,SPEAKING_OWNER_FIRST_SPEAK:'true'},{...pilot,SPEAKING_OWNER_FIRST_SPEAK:otherBook},
    {...on,SPEAKING_OWNER_PILOT:'false'},{...on,SPEAKING_OWNER_SUBJECT_ID:'sub_nope'}])
    assert.deepEqual(await seedOwnerFirstSpeak(db,env,now),{status:'off'});
  assert.deepEqual(rows(db),{jobs:[],speak:[],lessons:[]});
});

test('exact adult owner only: a guardian link, a missing call room or an open call leaves the book unchanged',async t=>{
  const db=await setup(t);
  assert.equal((await seedOwnerFirstSpeak(db,{...on,SPEAKING_ROOM:undefined},now)).status,'not_ready');
  db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES('usr_guardian','G','g@example.test','admin','active',1)").run();
  db.sqlite.prepare("INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES('usr_guardian',?,'usr_guardian','t')").run(owner);
  assert.equal((await seedOwnerFirstSpeak(db,on,now)).status,'not_ready');
  db.sqlite.prepare('DELETE FROM guardians').run();
  db.sqlite.prepare(`INSERT INTO speaking_calls(id,learner_id,subject_id,assignment_id,request_id,request_hash,scenario,consent_version,learning_day,started_at,deadline_at,status)
    VALUES('call_open',?,?,NULL,'req','hash','{}',2,?,1,300001,'open')`).run(owner,book,day);
  assert.equal((await seedOwnerFirstSpeak(db,on,now)).status,'not_ready');
  assert.deepEqual(rows(db).speak,[]);
});

test('legacy language planner: one tracked first Speak, replay-safe, independent of the other lanes',async t=>{
  const db=await setup(t);
  const first=await seedOwnerFirstSpeak(db,on,now);
  const ids=await firstSpeakIds(owner,book);
  assert.deepEqual(first,{status:'saved',...ids,learningDay:day});
  const {jobs:[job],speak:[row]}=rows(db);
  assert.equal(job.id,ids.jobId);
  assert.deepEqual([job.kind,job.purpose,job.trigger,job.status,job.language_plan,job.assignment_protocol,job.openai_calls],
    ['plan','daily','on_demand','succeeded',0,0,0]);
  const lane=JSON.parse(job.outcome).languagePlan.lanes[0];
  assert.deepEqual([lane.skill,lane.status,lane.assignmentId],['speak','saved',row.id]);
  assert.equal(row.scenario,lane.artifact.scenario);
  assert.deepEqual(JSON.parse(row.scenario),serverSpeakingActivity('de-DE',Number.parseInt(row.id.at(-1),16)));
  assert.ok(speakingAssessment(JSON.parse(row.scenario)),'the exercise has a completion check');
  assert.deepEqual((await readOpenSpeakingAssignments(db,owner,day,book)).map(open=>open.id),[row.id]);
  // Replay, a later day, and a concurrent call all read the one saved exercise. The finished job never changes.
  const before=rows(db);
  assert.deepEqual(await seedOwnerFirstSpeak(db,on,now),{status:'exists',...ids,learningDay:day});
  assert.deepEqual(await seedOwnerFirstSpeak(db,on,new Date('2026-04-02T08:00:00Z')),{status:'exists',...ids,learningDay:day});
  assert.deepEqual(rows(db),before);
  // The nightly planner still runs today for its own lanes; only Speak counts as assigned.
  await queueDaily(db,{},now);
  const planned=db.sqlite.prepare("SELECT * FROM ai_jobs WHERE trigger='scheduled' AND subject_id=?").get(book);
  assert.equal(planned.language_plan,1);
  const [lease]=await leaseJobs(db,client,{...capability,jobId:planned.id},'test',now,pilot);
  const context=JSON.parse((await readJob(db,lease.jobId)).context_snapshot);
  const reasons=Object.fromEntries(context.languagePlan.lanes.map(lane=>[lane.skill,lane.reason]));
  assert.equal(reasons.speak,'assigned_today');
  assert.notEqual(reasons.write,'assigned_today');
  await assert.doesNotReject(readLanguageCoverage(db,owner,book,'2026-03-30'));
});

test('legacy language planner: an in-flight daily job is never disturbed; a finished one is preserved',async t=>{
  const db=await setup(t);
  await queueDaily(db,{},now);
  const queued=rows(db).jobs;
  assert.equal(queued.length,1);
  assert.deepEqual(await seedOwnerFirstSpeak(db,on,now),{status:'day_taken'});
  assert.deepEqual(rows(db).jobs,queued);
  db.sqlite.prepare("UPDATE ai_jobs SET status='failed',finished_at=? WHERE id=?").run(now.toISOString(),queued[0].id);
  const finished=rows(db).jobs[0];
  assert.equal((await seedOwnerFirstSpeak(db,on,now)).status,'saved');
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(finished.id),finished);
});

test('Goal writer: never takes a slot Goal would use today, and never blocks a later Goal day',async t=>{
  const db=await setup(t);
  const env={...on,...goal};
  // Goal is eligible and has not written yet: wait for it.
  assert.equal(await goalDailyEligible(db,owner,book,day),true);
  assert.deepEqual(await seedOwnerFirstSpeak(db,env,now),{status:'regular_pending'});
  assert.deepEqual(rows(db).speak,[]);
  // Goal reserved today: its slot and lesson are left alone.
  await queueDaily(db,goal,now);
  const goalJob=rows(db).jobs;
  assert.equal(goalJob[0].assignment_protocol,1);
  assert.deepEqual(await seedOwnerFirstSpeak(db,env,now),{status:'day_taken'});
  assert.deepEqual(rows(db).jobs,goalJob);
  assert.deepEqual(rows(db).speak,[]);
});

test('Goal writer: a day Goal cannot use gets the first Speak; the next Goal day still opens',async t=>{
  const db=await setup(t);
  const env={...on,...goal};
  openPrimary(db);
  assert.equal(await goalDailyEligible(db,owner,book,day),false);
  const lessons=rows(db).lessons;
  assert.equal((await seedOwnerFirstSpeak(db,env,now)).status,'saved');
  assert.deepEqual(rows(db).lessons,lessons,'the open lesson is untouched');
  // The learner finishes the old lesson today; tomorrow Goal is eligible although Speak is still open.
  db.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-03-29T12:00:00.000Z' WHERE id='les_open_primary'").run();
  const tomorrow=new Date('2026-03-30T08:00:00Z');
  assert.equal(await goalDailyEligible(db,owner,book,'2026-03-30'),true);
  await queueDaily(db,goal,tomorrow);
  const next=db.sqlite.prepare("SELECT assignment_protocol,learning_day FROM ai_jobs WHERE trigger='scheduled'").get();
  assert.deepEqual({...next},{assignment_protocol:1,learning_day:'2026-03-30'});
});

test('a day that already has a single primary lesson is left unchanged',async t=>{
  const db=await setup(t);
  db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,assigned_date,payload,updated,package_version,slot,kind)
    VALUES('les_today',?,?,?,'{"title":"Bài hôm nay"}','t','3','primary','new')`).run(owner,book,day);
  const before=rows(db);
  assert.deepEqual(await seedOwnerFirstSpeak(db,on,now),{status:'day_taken'});
  assert.deepEqual(rows(db),before);
});
