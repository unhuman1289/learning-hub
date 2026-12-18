import { solReceipt } from './fixtures/sol-receipt.mjs';
// Scheduled Goal lessons with an optional Speak exercise for the exact owner-pilot book, through the real
// queue consumer with a closed fake for the provider. Synthetic data; no network, e-mail or provider call.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {consumeOpenAi} from '../build/openai-queue.ts';
import {grantConsentRow} from './speaking-owner-consent-fixture.mjs';
import {memoryDb} from './d1-adapter.mjs';
import {openingResult,languageGoal} from './fixtures/unified-assignment.mjs';
import {queueDaily} from '../lib/ai-jobs/queue.ts';
import {leaseJobs,readJob} from '../lib/ai-jobs/lease.ts';
import {applyResult} from '../lib/ai-jobs/result.ts';
import {goalDailyEligible} from '../lib/ai-jobs/goal-policy.ts';
import {readGoalDailyPlan} from '../lib/ai-jobs/goal-receipt.ts';
import {readOpenSpeakingAssignments} from '../lib/lesson-v2/language-assignments.ts';
import {discussionTopic,plannedDiscussion,practiceTopic,speakingAssessment} from '../lib/speaking/contracts.ts';
import {goalAssignmentResult} from '../lib/contracts/goal-assignment.ts';

const owner='usr_goal_speaking_owner';
const other='usr_goal_speaking_other';
const book='sub_ab000000000000000001';
const sibling='sub_ab000000000000000002';
const otherBook='sub_ab000000000000000003';
const day='2026-03-29';
const now=new Date(`${day}T08:00:00Z`);
const skill=id=>'sk_goalspeak'+id.slice(-4);
const pilot={
  HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:`${owner},${other}`,PROFILE_COOKIE_SECRET:'s'.repeat(40),
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',SPEAKING_ENABLED:'false',SPEAKING_ROOM:{},
  SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_PROFILE_ID:owner,SPEAKING_OWNER_ACCOUNT_ID:owner,SPEAKING_OWNER_SUBJECT_ID:book,
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'2',
};
const writer={GOAL_ASSIGNMENT_WRITER:JSON.stringify({fromDay:day,books:[owner,owner,other].map((learnerId,i)=>({learnerId,subjectId:[book,sibling,otherBook][i]}))})};
const client={id:'fixture',scopes:['jobs:plan'],purposes:['daily'],triggers:['scheduled']};
const leaseInput={kinds:['plan'],capabilities:['lesson-v3','roadmap-v2','adaptive-plan','goal-assignment-v1','language-scenario-v1'],max:1,
  runner:{name:'synthetic',version:'1',model:'fixture'}};
const topic={title:'Trò chuyện: chợ phiên cuối tuần',situation:'Bạn kể về một buổi chợ phiên ở Lübeck.',goal:'Kể ba điều bạn thấy và hỏi lại người nghe.'};

async function setup(t) {
  const db=memoryDb(); t.after(()=>db.sqlite.close());
  const user=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,1,'admin','active',1)");
  user.run(owner,'Owner',owner+'@example.test');
  user.run(other,'Other',other+'@example.test');
  const adult=db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')");
  adult.run(owner); adult.run(other);
  const subject=db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,?,'skill','active',?,?,1,'language','de-DE',?,'t','t')`);
  const skillRow=db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'appointment','Đổi giờ hẹn','active','user','t','t')`);
  // Legacy-track books skip the roadmap re-plan, like the existing Goal fixtures; each learner has one per track.
  for (const [id,learner,track] of [[book,owner,'Deutsch'],[sibling,owner,'AI'],[otherBook,other,'Deutsch']]) {
    subject.run(id,learner,'Deutsch '+id.slice(-1),languageGoal,track,learner);
    skillRow.run(skill(id),id,learner);
  }
  await grantConsentRow(db,{profile:owner,account:owner,subject:book,project:pilot.SPEAKING_OWNER_OPENAI_PROJECT});
  return db;
}

function lessonResult(context,speaking) {
  const result=openingResult(context,false);
  const s=result.subjects[0], lesson=s.primaryLesson, target=skill(s.subjectId);
  delete s.openingSteps;
  s.skillChanges=[];
  Object.assign(lesson,{kind:'new',title:'Lịch hẹn',targetSkills:[target]});
  for (const item of lesson.items) {
    item.prompt='Lịch hẹn: '+item.prompt;
    item.skills=[target];
    for (const criterion of item.rubric) criterion.skill=target;
  }
  for (const step of result.goalAssignment.scenario.steps) for (const item of step.items) item.skill=target;
  if (speaking!==undefined) result.goalAssignment.speaking=speaking;
  return result;
}

const reply=body=>Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(body)}]}]});
const speakRows=(db,subject=book)=>db.sqlite.prepare("SELECT * FROM language_assignments WHERE subject_id=? AND skill='speak'").all(subject);

async function scheduled(t,db,env,subject,choose) {
  try { t.mock.timers.enable({apis:['Date'],now}); } catch { /* already enabled for this test */ }
  db.setSqlClock(now);
  await queueDaily(db,env,now);
  const job=db.sqlite.prepare("SELECT * FROM ai_jobs WHERE subject_id=? AND learning_day=? AND kind='plan' AND purpose='daily'").get(subject,day);
  assert.equal(job.assignment_protocol,1,'the Goal writer owns the scheduled slot');
  let calls=0,acks=0,offer;
  const message={body:{jobId:job.id},ack:()=>acks++,retry:()=>assert.fail('unexpected retry')};
  const fetcher=async(url,input)=>{
    assert.equal(url,'https://api.openai.com/v1/responses','only the closed provider fake is reached');
    calls++;
    const context=JSON.parse((await readJob(db,job.id)).context_snapshot);
    offer=context.goalAssignment.speaking;
    void input;
    return reply(lessonResult(context,choose(offer)));
  };
  await consumeOpenAi({messages:[message]},env,()=>'',fetcher);
  return {job:await readJob(db,job.id),offer,calls,acks,rerun:()=>consumeOpenAi({messages:[message]},env,()=>'',fetcher)};
}

test('the scheduled Goal lesson carries one optional Speak exercise for the exact pilot book, planned vs saved',async t=>{
  const db=await setup(t);
  const env={DB:db,...pilot,...writer};
  const run=await scheduled(t,db,env,book,offer=>offer ? {mode:'discussion',topic} : null);
  assert.deepEqual([run.calls,run.acks],[1,1]);
  assert.deepEqual(run.offer,{protocol:1,locale:'de-DE',optional:true,modes:['roleplay','discussion'],maxMinutes:5,
    history:{offered:0,completed:0,lastOffered:null,lastMode:null}});
  assert.equal(run.job.status,'succeeded');
  const outcome=JSON.parse(run.job.outcome);
  const [row]=speakRows(db);
  assert.deepEqual(outcome.goalAssignment.speaking,{planned:'discussion',assignmentId:row.id,mode:'discussion'});
  assert.deepEqual([row.job_id,row.learning_day,row.est_minutes,row.completed_at],[run.job.id,day,5,null]);
  const scenario=JSON.parse(row.scenario);
  assert.deepEqual(scenario,plannedDiscussion('de-DE',topic));
  assert.equal(speakingAssessment(scenario),'discussion');
  // The written lesson is the same verified Goal delivery as before.
  const {lessonId}=outcome.goalAssignment.delivery;
  assert.deepEqual(await readGoalDailyPlan(db,owner,book,day),{id:run.job.id,status:'succeeded',learningDay:day,lessonIds:[lessonId]});
  assert.deepEqual((await readOpenSpeakingAssignments(db,owner,day,book)).map(open=>open.id),[row.id]);
  // A redelivered queue message changes nothing.
  const before={job:await readJob(db,run.job.id),rows:speakRows(db),lessons:db.sqlite.prepare('SELECT id FROM learning_lessons').all()};
  await run.rerun();
  assert.deepEqual({job:await readJob(db,run.job.id),rows:speakRows(db),lessons:db.sqlite.prepare('SELECT id FROM learning_lessons').all()},before);
  // Next day: the open Speak does not hold back the Goal lesson, and no second Speak is offered while it is open.
  db.sqlite.prepare("UPDATE learning_lessons SET completed_at=? WHERE id=?").run(`${day}T12:00:00.000Z`,lessonId);
  assert.equal(await goalDailyEligible(db,owner,book,'2026-03-30'),true);
});

test('role-play keeps the server scenario; the planner may also choose no Speak',async t=>{
  const db=await setup(t);
  const env={DB:db,...pilot,...writer};
  const run=await scheduled(t,db,env,book,()=>({mode:'roleplay'}));
  const [row]=speakRows(db);
  assert.ok([practiceTopic('de-DE','library'),practiceTopic('de-DE','community')].some(s=>JSON.stringify(s)===row.scenario));
  assert.equal(speakingAssessment(JSON.parse(row.scenario)),'rescheduling');
  assert.deepEqual(JSON.parse(run.job.outcome).goalAssignment.speaking,{planned:'roleplay',assignmentId:row.id,mode:'roleplay'});
  const db2=await setup(t);
  const none=await scheduled(t,db2,{DB:db2,...pilot,...writer},book,()=>null);
  assert.equal(none.job.status,'succeeded');
  assert.deepEqual(speakRows(db2),[]);
  assert.deepEqual(JSON.parse(none.job.outcome).goalAssignment.speaking,{planned:null,assignmentId:null,mode:null});
  assert.ok(discussionTopic('de-DE'));
});

test('Goal pins rubric 2 at issuance and an off switch leaves the existing assignment and replay intact',async t=>{
  const db=await setup(t);
  const env={DB:db,...pilot,...writer,SPEAKING_RUBRIC_V2_ENABLED:'true'};
  const run=await scheduled(t,db,env,book,()=>({mode:'discussion',topic}));
  const [row]=speakRows(db);
  assert.equal(run.job.status,'succeeded');
  assert.deepEqual(JSON.parse(row.scenario),{...plannedDiscussion('de-DE',topic),rubricVersion:2});
  assert.equal(speakingAssessment(JSON.parse(row.scenario)),'discussion');
  delete env.SPEAKING_RUBRIC_V2_ENABLED;
  await run.rerun();
  assert.deepEqual(speakRows(db),[row]);
  assert.deepEqual((await readOpenSpeakingAssignments(db,owner,'2026-03-30',book)).map(open=>open.id),[row.id]);
});

for (const [label,subject,change] of [
  ['another profile',otherBook,()=>{}],
  ['another notebook of the owner',sibling,()=>{}],
  ['notebook voice turned off',book,db=>db.sqlite.prepare("INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_at,updated_by) VALUES(?,1,0,'t',?)").run(book,owner)],
  ['household path only (no owner pilot)',book,()=>'household'],
]) test(`no Speak is offered or saved for ${label}; the written lesson is unchanged`,async t=>{
  const db=await setup(t);
  const household=change(db)==='household';
  const env={DB:db,...writer,...(household ? {OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',SPEAKING_ROOM:{},SPEAKING_ENABLED:'true',
    SPEAKING_PRIVACY_VERIFIED:'true',SPEAKING_ENDPOINT_ZDR_VERIFIED:'true',SPEAKING_PER_LEARNER:'2',SPEAKING_PER_DAY:'5'} : pilot)};
  const run=await scheduled(t,db,env,subject,offer=>offer ? {mode:'roleplay'} : null);
  assert.equal(run.offer,undefined);
  assert.equal(run.job.status,'succeeded');
  assert.deepEqual(speakRows(db,subject),[]);
});

test('a Speak choice without an offer is a contract error; lost readiness keeps the lesson and records no exercise',async t=>{
  const db=await setup(t);
  const env={...pilot,...writer};
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  await queueDaily(db,env,now);
  const jobFor=subject=>db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND learning_day=?").get(subject,day).id;
  const [siblingLease]=await leaseJobs(db,client,{...leaseInput,jobId:jobFor(sibling)},'test',now,env);
  const siblingContext=JSON.parse((await readJob(db,jobFor(sibling))).context_snapshot);
  assert.equal(siblingContext.goalAssignment.speaking,undefined);
  const refused=await applyResult(db,client,jobFor(sibling),siblingLease.leaseToken,lessonResult(siblingContext,{mode:'roleplay'}),false,now,undefined,undefined,[],{speaking:env});
  assert.notEqual(refused.status,200);
  assert.ok(JSON.stringify(refused).includes('goal_speaking'));
  assert.deepEqual(speakRows(db,sibling),[]);

  const [lease]=await leaseJobs(db,client,{...leaseInput,jobId:jobFor(book)},'test',now,env);
  const context=JSON.parse((await readJob(db,jobFor(book))).context_snapshot);
  assert.equal(context.goalAssignment.speaking.locale,'de-DE');
  // A call opens elsewhere before the plan is saved: the lesson still lands, the Speak exercise does not.
  db.sqlite.prepare(`INSERT INTO speaking_calls(id,learner_id,subject_id,assignment_id,request_id,request_hash,scenario,consent_version,learning_day,started_at,deadline_at,status)
    VALUES('call_open',?,?,NULL,'req','hash','{}',2,?,1,300001,'open')`).run(owner,book,day);
  const applied=await applyResult(db,client,jobFor(book),lease.leaseToken,lessonResult(context,{mode:'roleplay'}),false,now,undefined,undefined,[],{speaking:env});
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.ok(applied.outcome.goalAssignment.delivery.lessonId);
  assert.deepEqual(applied.outcome.goalAssignment.speaking,{planned:'roleplay',assignmentId:null,mode:null});
  assert.deepEqual(speakRows(db),[]);
});

test('the result contract keeps old Goal results valid and rejects a role-play topic',()=>{
  assert.ok(goalAssignmentResult.safeParse({protocol:1,scenario:null}).success);
  assert.ok(goalAssignmentResult.safeParse({protocol:1,scenario:null,speaking:null}).success);
  assert.ok(!goalAssignmentResult.safeParse({protocol:1,scenario:null,speaking:{mode:'roleplay',topic}}).success);
  assert.ok(!goalAssignmentResult.safeParse({protocol:1,scenario:null,speaking:{mode:'debate'}}).success);
});

test('0060 allows Speak only beside the same Goal job primary; every other mix stays refused',async t=>{
  const db=await setup(t);
  const iso=now.toISOString();
  const job=db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,assignment_protocol,language_plan)
    VALUES(?,'plan','daily',?,?,?,?,40,'succeeded',?,?,?,'2099',?,0)`);
  job.run('job_goal','scheduled',owner,book,day,'k1',iso,iso,1);
  job.run('job_other','on_demand',owner,book,day,'k2',iso,iso,0);
  db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,assigned_date,payload,updated,package_version,slot,kind,origin_job_id)
    VALUES('les_goal',?,?,?,'{}','t','3','primary','new','job_goal')`).run(owner,book,day);
  const speak=db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
    VALUES(?,?,?,?,'speak',?,?,5,?)`);
  const scenario=JSON.stringify(practiceTopic('de-DE'));
  assert.throws(()=>speak.run('la_other',owner,book,day,'job_other',scenario,iso),/does not match/);
  speak.run('la_goal',owner,book,day,'job_goal',scenario,iso);
  assert.throws(()=>db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,assigned_date,payload,updated,package_version,slot,kind)
    VALUES('les_second',?,?,?,'{}','t','3','primary','new')`).run(owner,book,day),/Cannot mix|UNIQUE/);
});

