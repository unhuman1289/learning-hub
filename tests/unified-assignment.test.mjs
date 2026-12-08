import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openNotebook } from '../lib/subjects/service.ts';
import { parseSubjectInput } from '../lib/subjects/policy.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { applyPreparedDaily, applyResult } from '../lib/ai-jobs/result.ts';
import { processJob } from '../lib/ai/job.mjs';
import { insertLessonV2, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { readLanguageCoverage } from '../lib/ai-jobs/language-coverage.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { recordListeningPlay, revealListening } from '../lib/lesson-v2/actions.ts';
import { parseSubmission, submitLesson } from '../lib/evidence/submit.ts';
import { queueSubmission } from './legacy-assessment-job.mjs';
import { memoryDb } from './d1-adapter.mjs';
import { queueDaily, queuePreparedDaily } from '../lib/ai-jobs/queue.ts';
import { beginDailyCron, finishDailyCron, reconcileDailyCron } from '../lib/ai-jobs/daily-journal.ts';
import { createManualPlan } from '../lib/ai-jobs/manual-plan.ts';
import { readGoalDailyPlan } from '../lib/ai-jobs/goal-receipt.ts';
import { createRequest, parseRequest } from '../lib/requests/service.ts';
import { readDailyNotebookPlan, requestGoalDailyPlan } from '../lib/ai-jobs/request-daily-plan.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';
import { createBackup } from '../lib/backup-store.ts';
import { day, domainGoal, job, languageGoal, learner, lesson, now, openingResult, otherLearner, outcomes, seedDomainSource, seedHistorical, subject, writer } from './fixtures/unified-assignment.mjs';

for (const through of ['0049', '0050']) {
  test(`frozen ${through} daily API and stored draft survive local export and restore`, async t => {
    const source = memoryDb({through});
    const restored = memoryDb();
    t.after(() => { source.sqlite.close(); restored.sqlite.close(); });
    seedHistorical(source);
    const snapshot = await createBackup(source, learner, now);
    restored.sqlite.exec(buildRestoreSql(snapshot));
    assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(), []);
    for (const db of [source, restored]) {
      assert.deepEqual(await readDailyNotebookPlan(db, learner, subject, day), {id:job, status:'succeeded', learningDay:day, lessonIds:[lesson]});
      assert.equal(await readDailyNotebookPlan(db, otherLearner, subject, day), null);
      assert.equal(db.sqlite.prepare('SELECT outcome FROM ai_jobs WHERE id=?').get(job).outcome, outcomes);
      assert.deepEqual({...db.sqlite.prepare('SELECT draft,draft_revision,origin_job_id FROM learning_lessons WHERE id=?').get(lesson)},
        {draft:'{"i1":{"answer":"Nháp thử"}}', draft_revision:2, origin_job_id:job});
    }
  });
}

test('0051 fences the same Berlin day and disallows old lease, call and apply writers', t => {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  const newDay = '2026-03-30';
  const insert = db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,
    status,dedupe_key,created_at,updated_at,expires_at,assignment_protocol)
    VALUES(?,'plan','daily','scheduled',?,?,?,40,'queued',?,'t','t','2099',?)`);
  assert.equal(insert.run('new',learner,subject,day,'goal:prior',1).changes,0);
  assert.equal(insert.run('new',learner,subject,newDay,'goal:new',1).changes,1);
  assert.equal(insert.run('old',learner,subject,newDay,'old:manual',0).changes,0);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET status='leased',runner='{}' WHERE id='new'").run().changes,0);
  assert.equal(db.sqlite.prepare(`UPDATE ai_jobs SET status='leased',runner='{"goalAssignmentProtocol":1}',
    context_snapshot='{"goalAssignment":{"protocol":1}}' WHERE id='new'`).run().changes,1);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET openai_calls=openai_calls+1 WHERE id='new'").run().changes,0);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET openai_calls=openai_calls+1,assignment_call_serial=openai_calls+1 WHERE id='new'").run().changes,1);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET apply_token='old' WHERE id='new'").run().changes,0);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET apply_token='goal-v1:new' WHERE id='new'").run().changes,1);
  const prepare = db.sqlite.prepare("INSERT INTO prepared_daily_plans(job_id,result,result_hash,created_at) VALUES('new',?,'hash','t')");
  assert.equal(prepare.run('{}').changes,0);
  assert.equal(prepare.run('{"goalAssignment":{"protocol":1}}').changes,1);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET status='failed' WHERE id='new'").run().changes,0);
  assert.equal(db.sqlite.prepare("DELETE FROM prepared_daily_plans WHERE job_id='new'").run().changes,0);
});

const client = {id:'fixture',scopes:['jobs:plan'],purposes:['daily','initial','request'],triggers:['scheduled','on_demand','deferred']};
const capabilities = ['lesson-v3','roadmap-v2','adaptive-plan','goal-assignment-v1'];
const runner = {name:'synthetic',version:'1',model:'fixture'};
const leaseInput = {kinds:['plan'],capabilities,max:1,runner};

for (const domain of [false,true]) test(`one initial author and writer for the ${domain?'German-medium domain':'language'} goal`, async t => {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  const owner = domain ? otherLearner : learner;
  const goal = domain ? domainGoal : languageGoal;
  const created = await openNotebook(db,writer,owner,owner,parseSubjectInput({title:'Deutsch',goal,sensitivity:domain?'clinical':'normal'}),now,{classifyOnOpen:true});
  assert.equal(created.goal,goal);
  assert.equal(created.framework.key,'milestones');
  assert.equal(created.setupProtocol,1);
  assert.equal(created.learningPurpose,null);
  if (domain) seedDomainSource(db,created.id);
  const row = db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(created.id);
  assert.ok(row);
  assert.deepEqual(await leaseJobs(db,client,{...leaseInput,capabilities:capabilities.slice(0,-1),jobId:row.id},'test',now),[]);
  const [lease] = await leaseJobs(db,client,{...leaseInput,jobId:row.id},'test',now);
  const context = JSON.parse((await readJob(db,row.id)).context_snapshot);
  assert.equal(context.goalAssignment.protocol,1);
  assert.equal(context.languagePlan,undefined);
  assert.equal(context.subjects[0].opening,undefined);
  assert.equal(context.subjects[0].goal,goal);
  assert.equal(context.goalAssignment.openedSources.length,Number(domain));
  const result = openingResult(context,domain);
  const dry = async body => applyResult(db,client,row.id,lease.leaseToken,body,true,now);
  const bad = structuredClone(result);
  bad.goalAssignment.scenario.steps[0].items.reverse();
  assert.equal((await dry(bad)).status,422);
  const inventedSource = structuredClone(result);
  inventedSource.goalAssignment.scenario.sourceIds = ['invented'];
  assert.equal((await dry(inventedSource)).status,422);
  assert.equal(db.sqlite.prepare('SELECT status FROM subjects WHERE id=?').get(created.id).status,'setup');
  assert.equal((await dry(result)).status,200,JSON.stringify(await dry(result)));
  const readState = async id => {const saved=await readJob(db,id);return {status:saved.status,outcome:saved.outcome&&JSON.parse(saved.outcome),resultHash:saved.result_hash};};
  let calls = 0;
  const processed = await processJob({
    context:async()=>context, heartbeat:async()=>({}), state:readState,
    async result(entry,body,dryRun) {
      const applied=await applyResult(db,client,entry.jobId,entry.leaseToken,body,dryRun,now);
      return {status:applied.status,body:applied};
    },
    fail:async(_lease,reason)=>assert.fail(reason),
  },lease,{name:'openai',queueVision:true,async run({user,system,schema}) {
    calls++;
    assert.match(system,/goalAssignment protocol 1/);
    assert.ok(schema.required.includes('goalAssignment'));
    assert.equal(schema.properties.subjects.items.properties.notebookSetup,undefined);
    assert.ok(user.includes(goal));
    assert.ok(user.includes('listeningLanguages'));
    return {json:result,usage:result.usage};
  }});
  assert.equal(processed.status,'succeeded',JSON.stringify(processed));
  assert.equal(calls,1);
  const {outcome} = await readState(row.id);
  const delivered = outcome.goalAssignment.delivery;
  assert.deepEqual(delivered.itemIds,['i1','i2','i3','i4','i5']);
  assert.equal(outcome.subjects[0].lessonIds[0],delivered.lessonId);
  const assignment = db.sqlite.prepare('SELECT * FROM goal_assignments WHERE job_id=?').get(row.id);
  assert.equal(assignment.metadata_hash,delivered.metadataHash);
  assert.equal(db.sqlite.prepare('SELECT learning_purpose FROM subjects WHERE id=?').get(created.id).learning_purpose,null);
  const saved = await readLessonV2(db,owner,delivered.lessonId);
  assert.equal(saved.sources.length,Number(domain));
  if(domain) assert.equal(saved.sources[0].readScope,'abstract');
  assert.deepEqual(JSON.parse(assignment.metadata).steps.flatMap(step=>step.items.map(item=>item.modality)),Array(5).fill(domain?'domain':'write'));
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM language_assignments').get().n,0);
  const restored = memoryDb(); t.after(()=>restored.sqlite.close());
  const snapshot = await createBackup(db,owner,now);
  const corrupt = structuredClone(snapshot);
  corrupt.tables.goal_assignments[0].metadata_hash='0'.repeat(64);
  assert.throws(()=>buildRestoreSql(corrupt),/invalid goal assignment/);
  corrupt.tables.goal_assignments=[];
  assert.throws(()=>buildRestoreSql(corrupt),/missing goal assignment/);
  restored.sqlite.exec(buildRestoreSql(snapshot));
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.deepEqual(await readLessonV2(restored,owner,delivered.lessonId),saved);
});

test('today, cron and management share one goal slot and verify the actual saved artifact', async t => {
  const db = memoryDb(); t.after(()=>db.sqlite.close());
  seedHistorical(db);
  const target = 'sub_05400000000000000002';
  const targetSkill = 'sk_syntheticGoalAppointment';
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Tên cũ của sổ thử','skill','active',?,'AI',1,'language','de-DE',?,'t','t')`).run(target,learner,languageGoal,learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'appointment','Đổi giờ hẹn','active','user','t','t')`).run(targetSkill,target,learner);
  const env = {...writer,OPENAI_ENABLED:'true'};
  const manualId = 'c0d0e0f0-0102-4030-8040-111213141516';
  await beginDailyCron(db,env,now);
  const [daily,manual] = await Promise.all([
    requestGoalDailyPlan(db,env,learner,target,now),createManualPlan(db,env,learner,manualId,target,now,true),queueDaily(db,env,now),
  ]);
  assert.equal(daily.id,manual.id);
  const [lease] = await leaseJobs(db,client,{...leaseInput,jobId:daily.id},'test',now);
  const context = JSON.parse((await readJob(db,daily.id)).context_snapshot);
  assert.equal(context.goalAssignment.cutoffPolicy,'completion');
  assert.equal(context.languagePlan,undefined);
  const result = laterResult(context,targetSkill,'Lịch hẹn buổi chiều');
  const first = await applyResult(db,client,daily.id,lease.leaseToken,result,false,now);
  assert.equal(first.status,200,JSON.stringify(first));
  const {lessonId}=first.outcome.goalAssignment.delivery;
  assert.deepEqual(await readGoalDailyPlan(db,learner,target,day),{id:daily.id,status:'succeeded',learningDay:day,lessonIds:[lessonId]});
  assert.deepEqual(await applyResult(db,client,daily.id,lease.leaseToken,result,false,now),{...first,replayed:true});
  await assert.rejects(applyResult(db,client,daily.id,lease.leaseToken,{...result,summary:'Kết quả khác'},false,now),{status:409});
  await finishDailyCron(db,now,false);
  await reconcileDailyCron(db,now);
  assert.equal(JSON.parse(db.sqlite.prepare('SELECT outcome FROM daily_cron_runs').get().outcome).subjects.find(row=>row.subjectId===target).lessonId,lessonId);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND learning_day=?').get(target,day).n,1);
  assert.equal((await requestGoalDailyPlan(db,{},learner,target,now)).id,daily.id);
  const next = new Date('2026-03-30T06:00:00Z');
  await assert.rejects(requestGoalDailyPlan(db,env,learner,target,next),{status:409});
  await assert.rejects(requestGoalDailyPlan(db,{},learner,target,next),{status:503});
  db.sqlite.prepare('DELETE FROM lesson_items WHERE lesson_id=? AND item_id=?').run(lessonId,'i5');
  assert.equal((await readGoalDailyPlan(db,learner,target,day)).status,'failed');
  await reconcileDailyCron(db,now);
  assert.equal(JSON.parse(db.sqlite.prepare('SELECT outcome FROM daily_cron_runs').get().outcome).subjects.find(row=>row.subjectId===target).status,'missing');
});

test('independently idempotent extras use the goal contract without using a primary slot',async t=>{
  const db=memoryDb(); t.after(()=>db.sqlite.close()); seedHistorical(db);
  const initial = await openNotebook(db,writer,learner,learner,parseSubjectInput({title:'Lịch hẹn thử',goal:languageGoal}),now);
  const initialJob = db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(initial.id).id;
  const [lease] = await leaseJobs(db,client,{...leaseInput,jobId:initialJob},'test',now);
  const initialContext = JSON.parse((await readJob(db,initialJob)).context_snapshot);
  const initialApplied = await applyResult(db,client,initialJob,lease.leaseToken,openingResult(initialContext,false),false,now);
  assert.equal(initialApplied.status,200,JSON.stringify(initialApplied));
  for (const [index,id] of ['c0d0e0f0-0102-4030-8040-111213141516','c0d0e0f0-0102-4030-8040-111213141517'].entries()) {
    const request = parseRequest({subjectId:initial.id,note:'Luyện đổi lịch tại thư viện',mode:'personal',clientRequestId:id});
    const sent = await createRequest(db,writer,learner,learner,request,now);
    const row = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(sent.id);
    const [lease] = await leaseJobs(db,client,{...leaseInput,jobId:row.job_id},'test',now);
    const context = JSON.parse((await readJob(db,row.job_id)).context_snapshot);
    assert.equal(context.goalAssignment.protocol,1);
    assert.equal(context.adaptive.mode,'personal');
    const result = laterResult(context,context.subjects[0].skills[0].skillId,'Bài thêm '+(index+1));
    const s = result.subjects[0];
    const extra = {...s.primaryLesson,kind:'exploration'};
    s.primaryLesson=null; s.action='no_action';
    result.explorations=[{requestId:sent.id,subjectId:initial.id,action:'assign',lesson:extra,reason:'Luyện tình huống tự chọn.'}];
    const applied=await applyResult(db,client,row.job_id,lease.leaseToken,result,false,now);
    assert.equal(applied.status,200,JSON.stringify(applied));
    assert.equal(applied.outcome.extraLessonIds[0],applied.outcome.goalAssignment.delivery.lessonId);
    const replay=await createRequest(db,{},learner,learner,request,now);
    assert.equal(replay.resultLessonId,applied.outcome.extraLessonIds[0]);
  }
  assert.deepEqual(db.sqlite.prepare('SELECT slot,count(*) n FROM learning_lessons WHERE subject_id=? GROUP BY slot').all(initial.id).map(r=>[r.slot,r.n]),
    [['extra',2],['primary',1]]);
});

function laterResult(context, skill, label) {
  const result = openingResult(context,false);
  const s = result.subjects[0];
  const lesson = s.primaryLesson;
  delete s.openingSteps;
  s.skillChanges=[];
  lesson.kind='new'; lesson.title=label; lesson.targetSkills=[skill];
  for (const item of lesson.items) {
    item.prompt=label+': '+item.prompt;
    item.skills=[skill];
    for (const criterion of item.rubric) criterion.skill=skill;
  }
  for (const step of result.goalAssignment.scenario.steps)
    for (const item of step.items) item.skill=skill;
  return result;
}

test('audio practice uses what the learner actually received and a canonical grade',async t=>{
  const db=memoryDb(); t.after(()=>db.sqlite.close()); seedHistorical(db);
  const target='sub_05400000000000000003';
  const skills=['sk_fixtureAudioTranscript','sk_fixtureNoPlayback','sk_fixtureAudioIndependent','sk_fixtureOtherTask','sk_fixtureOtherTaskTwo'];
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,created_by,created_at,updated_at)
    VALUES(?,?,'Lịch thử có ngữ liệu','skill','active',?,'AI',1,?,'t','t')`).run(target,learner,languageGoal,learner);
  for(const [index,skill] of skills.entries()) db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,?,'Xác nhận lịch','active','user','t','t')`).run(skill,target,learner,'private-goal-'+index);
  const env={...writer,OPENAI_ENABLED:'true'};
  const started=await requestGoalDailyPlan(db,env,learner,target,now);
  const voices={f:'fixture-f',m:'fixture-m'};
  const [lease]=await leaseJobs(db,client,{...leaseInput,jobId:started.id,capabilities:[...capabilities,'tts'],ttsVoices:{'de-DE':voices}},'test',now);
  const context=JSON.parse((await readJob(db,started.id)).context_snapshot);
  const result=laterResult(context,skills[0],'Tìm giờ hẹn');
  for(const [index,mapping] of result.goalAssignment.scenario.steps.flatMap(step=>step.items).entries()) {
    const item=result.subjects[0].primaryLesson.items[index];
    item.skills=[skills[index]];
    for(const criterion of item.rubric) criterion.skill=skills[index];
    mapping.skill=skills[index];
    if(index>=3) continue;
    const audio={lang:'de-DE',rate:0.8,maxPlays:2,transcript:'after_answer',lines:[{speaker:'a',text:'Am Freitag ist die Bibliothek offen.'}]};
    item.audio=audio; mapping.modality='listen';
    for(const voice of ['f','m']) {
      const {hash}=await audioVariant(audio,voices,voice);
      db.sqlite.prepare(`INSERT OR IGNORE INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
        VALUES(?,'de-DE',0.8,'{}',1000,12,?,?,'t')`).run(hash,'synthetic/'+hash,started.id);
    }
  }
  const bucket={head:async()=>({size:12})};
  const missing=await applyResult(db,client,started.id,lease.leaseToken,result,true,now,undefined,{head:async()=>null});
  assert.equal(missing.status,422);
  const applied=await applyResult(db,client,started.id,lease.leaseToken,result,false,now,undefined,bucket);
  assert.equal(applied.status,200,JSON.stringify(applied));
  const {lessonId}=applied.outcome.goalAssignment.delivery;
  await recordListeningPlay(db,learner,lessonId,'i1');
  await revealListening(db,learner,lessonId,'i1','transcript');
  await recordListeningPlay(db,learner,lessonId,'i3');
  const coverage = async targets => (await readLanguageCoverage(db,learner,target,'2026-03-30',targets)).find(row=>row.skill==='listen');
  assert.equal((await coverage()).independent,0);
  await assert.rejects(submitLesson(db,learner,lessonId,parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:0,
    answers:{i1:{answer:'Freitag'}}}),now),{status:400});
  const answers=Object.fromEntries(skills.map((_,index)=>['i'+(index+1),{answer:index===2?'Samstag':'Freitag'}]));
  const sub = await submitLesson(db,learner,lessonId,parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:0,answers}),now);
  assert.deepEqual(db.sqlite.prepare('SELECT item_id,support,stimulus FROM attempts WHERE lesson_id=? ORDER BY item_id LIMIT 3').all(lessonId).map(row=>Object.values(row)),
    [['i1','hint2','text'],['i2','none','text'],['i3','none','audio']]);
  assert.equal((await coverage()).independent,0);
  const grading=await queueSubmission(db,{},learner,sub.id,now);
  const grader={...client,purposes:['submission'],scopes:['jobs:assess']};
  const [assess]=await leaseJobs(db,grader,{...leaseInput,kinds:['assess'],jobId:grading.id},'test',now);
  const assessment=JSON.parse((await readJob(db,grading.id)).context_snapshot);
  const graded=await applyResult(db,grader,grading.id,assess.leaseToken,{contract:'assess-result/1',contextHash:assessment.contextHash,
    summary:'Nhận xét thử',grades:assessment.attempts.map(attempt=>({attemptId:attempt.attemptId,result:attempt.itemId==='i3'?'incorrect':'correct',
      score:attempt.itemId==='i3'?0:1,rubricScores:attempt.rubric.map(rule=>({criterion:rule.criterion,points:attempt.itemId==='i3'?0:rule.points,max:rule.points})),
      feedback:'Nhận xét thử.',correction:attempt.solution,errors:[],checkItem:null})),diagnosis:[],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null,usage:result.usage},false,now);
  assert.equal(graded.status,200,JSON.stringify(graded));
  assert.equal((await coverage([skills[0]])).independent,0);
  assert.equal((await coverage([skills[0]])).supported,0);
  assert.equal((await coverage([skills[1]])).independent,0);
  assert.equal((await coverage([skills[2]])).independent,1);
  assert.equal((await coverage()).independent,1);
});

test('prepared goal result drains on workerd after a local restore with creation off',async t=>{
  const source=memoryDb(); t.after(()=>source.sqlite.close()); seedHistorical(source);
  const target='sub_05400000000000000004', skill='sk_fixturePreparedSkill';
  source.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,created_by,created_at,updated_at)
    VALUES(?,?,'Lịch thử trước nửa đêm','skill','active',?,?,'t','t')`).run(target,learner,languageGoal,learner);
  source.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'appointment','Đổi lịch','active','user','t','t')`).run(skill,target,learner);
  const prior=openingResult({contextHash:'',subjects:[{subjectId:target,goal:languageGoal,slot:{openPrimaryLessonId:null},revision:0}],goalAssignment:{openedSources:[]}},false).subjects[0].primaryLesson;
  prior.kind='new'; delete prior.gradingMode; prior.items=prior.items.slice(0,1); prior.estMinutes=2;
  prior.items[0].skills=[skill]; prior.items[0].key={type:'text',accepted:['Freitag'],caseSensitive:false}; delete prior.items[0].rubric;
  prior.stages[1].itemIds=['i1']; prior.targetSkills=[skill];
  const previous = await insertLessonV2(source,{learnerId:learner,subjectId:target,day,lesson:prior,now});
  await submitLesson(source,learner,previous,parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:0,answers:{i1:{answer:'Freitag'}}}),now);
  const prepared=await queuePreparedDaily(source,writer,learner,previous,now);
  assert.ok(prepared.id);
  const [lease]=await leaseJobs(source,client,{...leaseInput,jobId:prepared.id},'test',now);
  const context=JSON.parse((await readJob(source,prepared.id)).context_snapshot);
  const result=laterResult(context,skill,'Buổi ôn tiếp theo');
  const s=result.subjects[0];
  assert.equal(context.adaptive.mode,'practice');
  assert.equal(context.adaptive.roadmapTask,'replan');
  s.primaryLesson.kind='review'; s.primaryLesson.sheet=null;
  s.primaryLesson.stages=s.primaryLesson.stages.filter(stage=>stage.stage==='independent');
  s.openingSteps=Array.from({length:5},(_,index)=>({title:'Bước kế '+(index+1),objective:'Thực hành '+(index+1),
    situation:'Lịch thử',skills:[skill],requires:[],kind:'new',band:1}));
  const staged=await applyResult(source,client,prepared.id,lease.leaseToken,result,false,now);
  assert.equal(staged.status,200,JSON.stringify(staged));
  assert.deepEqual(staged.outcome,{prepared:true});
  const snapshot=await createBackup(source,learner,now);
  const next = new Date('2026-03-29T22:00:00Z');
  source.sqlite.prepare('UPDATE subjects SET revision=revision+1 WHERE id=?').run(target);
  await applyPreparedDaily(source,next);
  assert.equal((await readJob(source,prepared.id)).status,'failed');
  assert.equal(source.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE subject_id=?').get(target).n,1);
  const {Miniflare}=await import('miniflare');
  const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',d1Databases:{DB:'synthetic-goal-prepare'},
    compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat']});
  t.after(()=>mf.dispose());
  const restored=await mf.getD1Database('DB');
  const definitions=source.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await restored.batch(definitions.map(row=>restored.prepare(row.sql)));
  for(const id of [learner,otherLearner]) await restored.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner','active',1)")
    .bind(id,id+'@example.test').run();
  await restored.batch(buildRestoreSql(snapshot).split('\n').filter(Boolean).map(sql=>restored.prepare(sql)));
  assert.equal((await readJob(restored,prepared.id)).status,'prepared');
  assert.deepEqual((await restored.prepare('PRAGMA foreign_key_check').all()).results,[]);
  assert.deepEqual(await applyPreparedDaily(restored,next),{failed:0});
  const saved=await readJob(restored,prepared.id);
  assert.equal(saved.status,'succeeded');
  const delivered=JSON.parse(saved.outcome).goalAssignment.delivery.lessonId;
  assert.deepEqual((await readGoalDailyPlan(restored,learner,target,context.learningDay)).lessonIds,[delivered]);
  assert.equal(JSON.parse(saved.outcome).goalAssignment.protocol,1);
  assert.ok(await restored.prepare('SELECT 1 FROM attempts WHERE lesson_id=?').bind(previous).first());
  assert.deepEqual(await applyPreparedDaily(restored,next),{failed:0});
  assert.equal((await readJob(restored,prepared.id)).outcome,saved.outcome);
});

test('standalone exploration stays extra-only and uses the same scoped receipt',async t=>{
  const db=memoryDb(); t.after(()=>db.sqlite.close()); seedHistorical(db);
  const asked=await createRequest(db,writer,learner,learner,parseRequest({kind:'explore',text:'Thiết kế một lịch ôn theo các khoảng nghỉ.',urgency:'now'}),now);
  assert.equal(asked.subjectId,null);
  const {job_id:id}=db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(asked.id);
  const [lease]=await leaseJobs(db,client,{...leaseInput,jobId:id},'test',now);
  const context=JSON.parse((await readJob(db,id)).context_snapshot);
  const target=context.subjects[0].subjectId;
  const result=laterResult(context,'key:study-breaks','Khoảng nghỉ giữa lượt ôn');
  for(const step of result.goalAssignment.scenario.steps) for(const item of step.items) item.modality='domain';
  const [entry]=result.subjects;
  result.explorations=[{requestId:asked.id,subjectId:null,action:'assign',lesson:{...entry.primaryLesson,kind:'exploration'},reason:'Lên một lịch thử.'}];
  entry.primaryLesson=null; entry.action='no_action';
  const applied=await applyResult(db,client,id,lease.leaseToken,result,false,now);
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.deepEqual(applied.outcome.extraLessonIds,[applied.outcome.goalAssignment.delivery.lessonId]);
  assert.equal(db.sqlite.prepare('SELECT system_kind FROM subjects WHERE id=?').get(target).system_kind,'explore');
  assert.equal(db.sqlite.prepare('SELECT slot FROM learning_lessons WHERE subject_id=?').get(target).slot,'extra');
});
