import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { memoryDb } from './d1-adapter.mjs';
import { enqueue, queueDaily, queuePreparedDaily } from '../lib/ai-jobs/queue.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { applyPreparedDaily, applyResult } from '../lib/ai-jobs/result.ts';
import { insertLessonV2 } from '../lib/lesson-v2/store.ts';
import { beginDailyCron, finishDailyCron, reconcileDailyCron } from '../lib/ai-jobs/daily-journal.ts';
import { collectAlerts } from '../lib/alerts.ts';
import { createManualPlan, readManualPlan } from '../lib/ai-jobs/manual-plan.ts';
import { finishStaleDailyLease } from '../lib/ai-jobs/daily-context.ts';
import { todayFor } from '../lib/today.ts';
import { readSpeakingAssignment } from '../lib/lesson-v2/language-assignments.ts';
import { processJob } from '../lib/ai/job.mjs';
import { audioVariant } from '../lib/audio/hash.mjs';
import { openAiLanguageVoices } from '../lib/audio/openai-voices.ts';

const learner = 'synthetic-learner';
const subject = 'sub_aaaaaaaaaaaaaaaaaaaa';
const now = new Date('2026-03-29T08:00:00Z');
const day = '2026-03-29';
const yesterday = '2026-03-28';
const skill = 'sk_syntheticlanguage';
const scientificNote = JSON.parse(readFileSync(new URL('../fixtures/lessons/reading-d1.json',import.meta.url)));
const germanLesson = JSON.parse(readFileSync(new URL('../fixtures/lessons/deutsch-modalverb.json',import.meta.url)));
const listeningLesson = JSON.parse(readFileSync(new URL('../fixtures/lessons/deutsch-listening.json',import.meta.url)));
const client = {id:'test-runner',scopes:['jobs:plan'],purposes:['daily'],triggers:['scheduled'],learnerIds:[learner]};
const request = {
  kinds:['plan'],max:1,capabilities:['lesson-v3','adaptive-plan','language-plan-v1','language-call-v1'],
  runner:{name:'synthetic',version:'1',model:'none'},
};

function lessonPackage(entry) {
  const lesson = structuredClone(entry);
  return {...lesson,contract:'lesson-package/3',knowledge:[],kind:'new',targetSkills:[skill],reasonRefs:[skill],
    items:lesson.items.map(item=>({...item,skills:[skill],...(item.rubric && {
      rubric:item.rubric.map(criterion=>({...criterion,skill})),
    })}))};
}

function setup(t, locale = 'de-DE') {
  const db = memoryDb();
  t.after(()=>db.sqlite.close());
  db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner','demo@example.test','learner','active',1)").run(learner);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(learner);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ ngôn ngữ thử','skill','active','language',?,?,'t','t')`).run(subject,learner,locale,learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'synthetic-language','Kỹ năng thử','active','user','t','t')`).run(skill,subject,learner);
  return db;
}

async function start(db, capability = request) {
  await queueDaily(db,{},now);
  const job = db.sqlite.prepare('SELECT * FROM ai_jobs WHERE learning_day=? AND subject_id=?').get(day,subject);
  const [lease] = await leaseJobs(db,client,capability,'test',now);
  assert.equal(lease?.jobId,job?.id);
  const current = await readJob(db,job.id);
  return {job,lease,context:JSON.parse(current.context_snapshot)};
}

function result(context, assignments) {
  return {
    contract:'plan-result/1',contextHash:context.contextHash,summary:'Kế hoạch thử',subjects:[],explorations:[],
    languagePlan:{protocol:1,subjectId:subject,expectedRevision:context.subjects[0].revision,assignments,reason:'Hẹn kỹ năng còn lại dịp sau.'},
    usage:{model:'none',inputTokens:0,outputTokens:0,ms:0},
  };
}

const reading = () => ({type:'reader',skill:'read',lesson:lessonPackage(scientificNote)});
const speaking = () => ({type:'call',skill:'speak',scenario:{
  locale:'de-DE',title:'Đổi giờ hẹn',situation:'Cuộc hẹn thử với thư viện',learnerRole:'Người đặt hẹn',partnerRole:'Nhân viên thư viện',
  goal:'Nêu yêu cầu và xác nhận giờ hẹn',criteria:['Nêu nhu cầu đổi giờ','Xác nhận khung giờ mới'],maxSeconds:300,
}});

test('one language job saves Read and Speak atomically while yesterday’s Write stays open', async t => {
  const db = setup(t);
  const priorJob = await enqueue(db,{}, {learnerId:learner,subjectId:subject,kind:'plan',purpose:'daily',learningDay:yesterday},new Date('2026-03-28T15:00:00Z'));
  const previous = await insertLessonV2(db,{learnerId:learner,subjectId:subject,day:yesterday,lesson:lessonPackage(germanLesson),originJobId:priorJob.id});
  db.sqlite.prepare("UPDATE learning_lessons SET language_skill='write' WHERE id=?").run(previous);
  db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,reader_lesson_id,est_minutes,created_at)
    VALUES('prior-write',?,?,?,'write',?,?,25,?)`).run(learner,subject,yesterday,priorJob.id,previous,now.toISOString());
  await beginDailyCron(db,{},now);
  const {job,lease,context} = await start(db);
  assert.equal(job.language_plan,1);
  assert.deepEqual(context.languagePlan.lanes.map(({skill,reason})=>[skill,reason]),[
    ['read','eligible'],['write','prior_incomplete'],['listen','audio_unavailable'],['speak','eligible'],
  ]);
  const body = result(context,[reading(),speaking()]);
  const run = () => applyResult(db,client,job.id,lease.leaseToken,body,false,now);
  const dry = await applyResult(db,client,job.id,lease.leaseToken,body,true,now);
  assert.equal(dry.status,200,JSON.stringify(dry));
  const batch = db.batch;
  const dropSpeak = t.mock.method(db,'batch',statements=>{
    const replaced = statements.map(statement=>{
      if (!statement.sql.startsWith('INSERT INTO language_assignments')) return statement;
      const params = [...statement.params];
      params[5] = JSON.stringify(JSON.parse(params[5]).filter(entry=>entry.skill!=='speak'));
      return {sql:statement.sql,params};
    });
    return batch(replaced);
  });
  await assert.rejects(run(),{status:409});
  dropSpeak.mock.restore();
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM language_assignments WHERE job_id=?').get(job.id).n,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(job.id).n,0);
  const saved = await run();
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal((await readJob(db,job.id)).status,'succeeded');
  assert.deepEqual(saved.outcome.languagePlan.lanes.map(({skill,status})=>[skill,status]),[
    ['read','saved'],['write','ineligible'],['listen','ineligible'],['speak','saved'],
  ]);
  assert.equal(saved.outcome.subjects[0].lessonIds.length,1);
  assert.equal(db.sqlite.prepare('SELECT completed_at FROM learning_lessons WHERE id=?').get(previous).completed_at,null);
  const dashboard = await todayFor(db,learner,now,'viewer');
  assert.deepEqual(dashboard.items.filter(item=>item.lessonId || item.speakingId).map(item=>item.languageSkill).sort(),['read','speak','write']);
  assert.deepEqual(dashboard.assignmentSummaries,[{subjectId:subject,notStarted:3,inProgress:0,grading:0,correction:0,completed:0,weekAssigned:3,weekCompleted:0}]);
  const speakId = saved.outcome.languagePlan.lanes.find(lane=>lane.skill==='speak').assignmentId;
  assert.equal((await readSpeakingAssignment(db,learner,speakId,day)).scenario.locale,'de-DE');
  assert.equal(await readSpeakingAssignment(db,'other-learner',speakId,day),null);
  assert.deepEqual((await run()).outcome,saved.outcome);
  await queueDaily(db,{},now);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND learning_day=?').get(subject,day).n,1);
  await finishDailyCron(db,now,false);
  const journal = () => db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs WHERE learning_day=?').get(day);
  const nightly = (await collectAlerts(db,{},now)).filter(alert=>alert.code.startsWith('nightly-'));
  assert.deepEqual(nightly,[]);
  assert.equal(journal().status,'verified');
  assert.deepEqual(JSON.parse(journal().outcome).subjects[0].languageLanes,saved.outcome.languagePlan.lanes);
  db.sqlite.prepare("DELETE FROM language_assignments WHERE job_id=? AND skill='speak'").run(job.id);
  const incomplete = (await collectAlerts(db,{},now)).filter(alert=>alert.code.startsWith('nightly-')).map(alert=>alert.code);
  assert.deepEqual(incomplete,['nightly-check-missing','nightly-plan-missing']);
  assert.equal(journal().status,'pending');
  assert.equal(JSON.parse(journal().outcome).subjects[0].status,'missing');
  assert.equal(JSON.parse(journal().outcome).subjects[0].languageLanes.find(lane=>lane.skill==='speak').status,'missing');
});

test('cron, manual and preparation reuse one Berlin job and manual retries can find it after midnight', async t => {
  const db = setup(t);
  const previous = await insertLessonV2(db,{learnerId:learner,subjectId:subject,day:yesterday,lesson:lessonPackage(germanLesson)});
  db.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-03-28T15:00:00Z' WHERE id=?").run(previous);
  const requestId = crypto.randomUUID();
  const [,manual,prepared] = await Promise.all([
    queueDaily(db,{},now),
    createManualPlan(db,{},learner,requestId,subject,now),
    queuePreparedDaily(db,{},learner,previous,new Date('2026-03-28T17:00:00Z')),
  ]);
  assert.equal(prepared.id,manual.id);
  assert.equal(await readManualPlan(db,'other-learner',requestId),null);
  assert.equal((await createManualPlan(db,{},learner,requestId,subject,new Date('2026-03-30T12:00:00Z'))).id,manual.id);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND learning_day=?').get(subject,day).n,1);
});

test('a stale prepared language plan and a stale live lease replan only within the same job budget', async t => {
  const db = setup(t);
  const previous = await insertLessonV2(db,{learnerId:learner,subjectId:subject,day:yesterday,lesson:lessonPackage(germanLesson)});
  db.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-03-28T15:00:00Z' WHERE id=?").run(previous);
  const before = new Date('2026-03-28T17:00:00Z');
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-submit',?,?,'whole-lesson','prior-submit','hash','graded','2026-03-28T15:00:00Z')`).run(learner,previous);
  const job = await queuePreparedDaily(db,{},learner,previous,before);
  const [lease] = await leaseJobs(db,client,request,'test',before);
  const context = JSON.parse((await readJob(db,job.id)).context_snapshot);
  const prepared = await applyResult(db,client,job.id,lease.leaseToken,result(context,[reading()]),false,before);
  assert.deepEqual(prepared.outcome,{prepared:true});
  db.sqlite.prepare("UPDATE ai_jobs SET openai_calls=1 WHERE id=?").run(job.id);
  db.sqlite.prepare("UPDATE learning_lessons SET completed_at=NULL WHERE id=?").run(previous);
  await applyPreparedDaily(db,now);
  assert.equal((await readJob(db,job.id)).status,'queued');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans WHERE job_id=?').get(job.id).n,0);
  const [renewed] = await leaseJobs(db,client,request,'test',now);
  assert.equal(renewed.jobId,job.id);
  const latest = await readJob(db,job.id);
  assert.equal(JSON.parse(latest.context_snapshot).languagePlan.lanes[0].reason,'initial_incomplete');
  db.sqlite.prepare("UPDATE ai_jobs SET openai_calls=2 WHERE id=?").run(job.id);
  assert.equal((await finishStaleDailyLease(db,latest,now)).status,'failed');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=?').get(subject).n,1);
});

test('synthetic runner gets a language-only schema and saves the real scheduled group', async t => {
  const db = setup(t);
  const {job,lease,context} = await start(db);
  let calls = 0;
  const save = async (_lease,body,dry) => {
    const response = await applyResult(db,client,job.id,lease.leaseToken,body,dry,now);
    return {status:response.status,body:response};
  };
  const outcome = await processJob({
    context:async()=>context,result:save,heartbeat:async()=>{},fail:async()=>{},
    state:async()=>{
      const current = await readJob(db,job.id);
      return {status:current.status,outcome:current.outcome ? JSON.parse(current.outcome) : null,resultHash:current.result_hash};
    },
  },lease,{
    name:'synthetic',run:async ({schema})=>{
      calls++;
      assert.equal(schema.properties.subjects.maxItems,0);
      assert.deepEqual(schema.properties.languagePlan.properties.assignments.items.oneOf.map(branch=>branch.properties.skill.const),['read','write','speak']);
      return {json:result(context,[reading(),speaking()]),usage:{model:'synthetic',inputTokens:0,outputTokens:0,ms:0}};
    },
  },{getPrompt:()=>''});
  assert.equal(calls,1,JSON.stringify(outcome));
  assert.equal((await readJob(db,job.id)).status,'succeeded',JSON.stringify(outcome));
});

test('all four language lanes fit one guarded batch and Listen requires both cached voices',async t=>{
  const db = setup(t);
  const {job,lease,context} = await start(db,{...request,capabilities:[...request.capabilities,'tts'],ttsVoices:openAiLanguageVoices});
  const writingLesson = lessonPackage(germanLesson);
  writingLesson.estMinutes=10;
  writingLesson.gradingMode='whole-lesson';
  writingLesson.items=writingLesson.items.slice(0,3).map((item,index)=>{
    const open={...item};
    delete open.key;
    delete open.choices;
    return {...open,input:'short',attachment:'none',estMinutes:[3,3,4][index],
      rubric:['Giải thích cách dùng động từ','Nêu ý nghĩa của câu'].map(criterion=>({criterion,points:1,skill}))};
  });
  writingLesson.stages=writingLesson.stages.map(stage=>({...stage,itemIds:stage.itemIds.filter(id=>writingLesson.items.some(item=>item.id===id))}));
  const listening = lessonPackage(listeningLesson);
  listening.sheet=structuredClone(germanLesson.sheet);
  const selected = [reading(),{type:'reader',skill:'write',lesson:writingLesson},{type:'reader',skill:'listen',lesson:listening},speaking()];
  const bucket = {head:async()=>({size:512})};
  const apply = (body,dry=true) => applyResult(db,client,job.id,lease.leaseToken,body,dry,now,undefined,bucket);
  const missing = await apply(result(context,selected));
  assert.equal(missing.status,422);
  assert.ok(missing.errors.some(error=>error.code==='language_audio'),JSON.stringify(missing));
  const voice = context.tts.voices['de-DE'];
  const counts = {heads:0};
  t.mock.method(bucket,'head',async()=>{counts.heads++;return {size:512};});
  for (const {audio} of listening.items) if (audio) for (const variant of ['f','m']) {
    const {hash}=await audioVariant(audio,voice,variant);
    db.sqlite.prepare(`INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      VALUES(?,?,?,'{}',1800,512,?,?,?)`).run(hash,audio.lang,audio.rate,'synthetic/'+hash,job.id,now.toISOString());
  }
  const tooLong=structuredClone(selected);
  tooLong[0].lesson.estMinutes=16;
  assert.ok((await apply(result(context,tooLong))).errors.some(error=>error.code==='language_minutes'));
  const wrongLocale=structuredClone(selected);
  wrongLocale[3].scenario.locale='zh-CN';
  assert.ok((await apply(result(context,wrongLocale))).errors.some(error=>error.code==='language_scenario'));
  const batch = db.batch;
  let statements = [];
  t.mock.method(db,'batch',rows=>{statements=rows;return batch(rows);});
  counts.heads=0;
  const saved = await apply(result(context,selected),false);
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal(saved.outcome.languagePlan.lanes.filter(lane=>lane.status==='saved').length,4);
  assert.equal(saved.outcome.subjects[0].lessonIds.length,3);
  assert.equal(counts.heads,4);
  assert.ok(statements.length<=15, 'atomic statements '+statements.length);
  assert.ok(Math.max(...statements.map(statement=>statement.params.length))<100);
});

test('a Speak-only outcome is successful with no reader and fences prior Worker singleton writes', async t => {
  const db = setup(t);
  await beginDailyCron(db,{},now);
  const {job,lease,context} = await start(db);
  const saved = await applyResult(db,client,job.id,lease.leaseToken,result(context,[speaking()]),false,now);
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal((await readJob(db,job.id)).status,'succeeded');
  assert.deepEqual(saved.outcome.subjects[0].lessonIds,[]);
  assert.equal(saved.outcome.languagePlan.lanes.find(lane=>lane.skill==='speak').status,'saved');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,0);
  await finishDailyCron(db,now,false);
  await reconcileDailyCron(db,now);
  const journal = db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs WHERE learning_day=?').get(day);
  assert.equal(journal.status,'verified');
  assert.deepEqual(JSON.parse(journal.outcome).subjects[0].languageLanes,saved.outcome.languagePlan.lanes);
  await assert.rejects(insertLessonV2(db,{learnerId:learner,subjectId:subject,day,lesson:lessonPackage(germanLesson)}),/Cannot mix/);
});

test('a prior Worker cannot lease a new language job and an empty selection records omissions', async t => {
  const db = setup(t);
  await queueDaily(db,{},now);
  const job = db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=? AND learning_day=?').get(subject,day);
  const old = db.sqlite.prepare("UPDATE ai_jobs SET status='leased',runner='{}' WHERE id=?").run(job.id);
  assert.equal(old.changes,0);
  assert.deepEqual(await leaseJobs(db,client,{...request,capabilities:['lesson-v3','adaptive-plan']},'test',now),[]);
  const {lease,context} = await start(db);
  const saved = await applyResult(db,client,job.id,lease.leaseToken,result(context,[]),false,now);
  assert.equal(saved.status,200);
  assert.equal((await readJob(db,job.id)).status,'cancelled');
  assert.equal(saved.outcome.languagePlan.lanes.filter(lane=>lane.status==='not_selected').length,3);
  assert.equal(saved.outcome.languagePlan.lanes.filter(lane=>lane.status==='ineligible').length,1);
});
