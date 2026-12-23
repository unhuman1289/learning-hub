import { readTransferConsent, readTransferPilotStatus, saveTransferPilotStatus, transferPilotPin } from '../lib/ai-jobs/transfer-consent.ts';
import { transferWitnessPrompt } from '../lib/ai-jobs/transfer-witness.ts';
import { confirmTutorHelp, openTutorTurn } from '../lib/tutor/service.ts';
import { tutorContext } from '../lib/tutor/context.ts';
import { seedErrorEvidence } from './fixtures/error-revisit.mjs';
import { assertTransferRevisitCurrent, dueErrorRevisit } from '../lib/ai-jobs/error-revisit.ts';
import { recomputeSkill, skillEvidence } from '../lib/learner-model/recompute.ts';
import { transferPilotCases } from '../lib/ai-jobs/transfer-pilot-cases.ts';
import { transferWitnessVersion } from '../lib/ai-jobs/transfer-witness.ts';
import { grantVerifiedPlannerSpeaking, verifiedSpeakingPlanner } from './speaking-owner-consent-fixture.mjs';
import { solReceipt } from './fixtures/sol-receipt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openNotebook, updateSubject } from '../lib/subjects/service.ts';
import { parseSubjectInput } from '../lib/subjects/policy.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { applyPreparedDaily, applyResult } from '../lib/ai-jobs/result.ts';
import { processJob } from '../lib/ai/job.mjs';
import { insertLessonV2, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { readLanguageCoverage } from '../lib/ai-jobs/language-coverage.ts';
import { dueGoalRecall, dueLanguageRecall } from '../lib/ai-jobs/language-recall.ts';
import { hasLanguageExpression } from '../lib/ai-jobs/goal-language-evidence.ts';
import { recoverAssessmentHandoff } from '../lib/ai-jobs/assessment-recovery.ts';
import { sha256Hex } from '../lib/hash.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { recordListeningPlay, reveal, revealListening } from '../lib/lesson-v2/actions.ts';
import { parseSubmission, submitLesson } from '../lib/evidence/submit.ts';
import { queueSubmission } from './legacy-assessment-job.mjs';
import { memoryDb } from './d1-adapter.mjs';
import { addDays } from '../lib/learner-model/rules.ts';
import { completeLesson, recordSupport, saveDraft } from '../lib/lesson-v2/actions.ts';
import { readJourney, setJourneyStepDeferred } from '../lib/lesson-v2/journey.ts';
import { createDispute } from '../lib/disputes/service.ts';
import { appointmentStep,journeyBook,journeyResult,skillId } from './fixtures/language-journey.mjs';
import { enqueue, queueDaily, queuePreparedDaily } from '../lib/ai-jobs/queue.ts';
import { beginDailyCron, finishDailyCron, reconcileDailyCron } from '../lib/ai-jobs/daily-journal.ts';
import { createManualPlan } from '../lib/ai-jobs/manual-plan.ts';
import { readGoalDailyPlan } from '../lib/ai-jobs/goal-receipt.ts';
import { createRequest, parseRequest } from '../lib/requests/service.ts';
import { readDailyNotebookPlan, requestGoalDailyPlan } from '../lib/ai-jobs/request-daily-plan.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';
import { createBackup } from '../lib/backup-store.ts';
import { clinicFacts, day, domainGoal, job, languageGoal, libraryFacts, learner, lesson, now, openingResult, otherLearner, outcomes, readCriterion, seedDomainSource, seedHistorical, seedLibrarySource, seedUnpublishedSourceNotes, subject, writer, writeCriterion } from './fixtures/unified-assignment.mjs';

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

for (const scenarioType of [false,true,'edited-reverted','shared-owner','shared-child','shared-hidden']) test(`one initial author and writer for the ${typeof scenarioType==='string'?scenarioType:scenarioType?'German-medium domain':'language'} goal`, async t => {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  const preservesManual=scenarioType==='edited-reverted';
  const domain=scenarioType===true;
  if(!domain)db.sqlite.exec('INSERT INTO notebook_profile_storage_gate VALUES(1,1)');
  const owner = domain ? otherLearner : learner;
  const shared=String(scenarioType).startsWith('shared-');
  const applyOptions=shared?{speaking:{HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:scenarioType==='shared-hidden'?otherLearner:owner}}:{};
  if(shared){
    db.sqlite.prepare('UPDATE user SET email_verified=1 WHERE id=?').run(owner);
    db.sqlite.prepare("INSERT INTO learner_settings(user_id,updated,role) VALUES(?,'t',?)").run(owner,scenarioType==='shared-child'?'child':'adult');
    db.sqlite.prepare("INSERT INTO speaking_profile_verifications(learner_id,account_id,generation,verified_at) VALUES(?,?,1,1)").run(owner,owner);
  }
  const goal = domain ? domainGoal : languageGoal;
  const created = await openNotebook(db,writer,owner,owner,parseSubjectInput({title:'Deutsch',goal,sensitivity:domain?'clinical':'normal'}),now,{classifyOnOpen:true});
  assert.equal(created.goal,goal);
  assert.equal(created.framework.key,'milestones');
  assert.equal(created.setupProtocol,1);
  assert.equal(created.learningPurpose,null);
  if (domain) {
    seedDomainSource(db,created.id);
    seedUnpublishedSourceNotes(db,created.id);
  }
  if (preservesManual) {
    await updateSubject(db,owner,created.id,{goal:goal+' tạm',revision:created.revision},now);
    await updateSubject(db,owner,created.id,{goal,revision:created.revision+1},now);
  }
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
  const profile=domain?'Học cách giải thích căn cứ của chỉ định trong ca tim mạch mô phỏng; diễn giải bằng tiếng Đức.':'Tập viết lời hỏi lại giờ hẹn bằng tiếng Đức; luyện thêm với tình huống tương tự.';
  result.subjects[0].notebookSetup={template:'skill',goal:profile,level:'',curriculum:'',instructions:''};

  assert.deepEqual(context.goalAssignment.languageOpportunities,domain ? [] : ['write']);
  const dry = async body => applyResult(db,client,row.id,lease.leaseToken,body,true,now,undefined,undefined,[],applyOptions);
  const bad = structuredClone(result);
  bad.goalAssignment.scenario.steps[0].items.reverse();
  assert.equal((await dry(bad)).status,422);
  if (domain) {
    const relabelled=structuredClone(result);
    for(const entry of relabelled.goalAssignment.scenario.steps.flatMap(step=>step.items)) entry.modality='write';
    assert.ok((await dry(relabelled)).errors.some(issue=>issue.code==='goal_competency'));
    for(const [index,entry] of relabelled.goalAssignment.scenario.steps.flatMap(step=>step.items).entries()) {
      entry.competency='write';
      relabelled.subjects[0].primaryLesson.items[index].rubric[0].criterion='Diễn đạt được ý bằng ngôn ngữ đích';
    }
    assert.ok((await dry(relabelled)).errors.some(issue=>issue.code==='goal_competency'));
  }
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
      const applied=await applyResult(db,client,entry.jobId,entry.leaseToken,body,dryRun,now,undefined,undefined,[],applyOptions);
      return {status:applied.status,body:applied};
    },
    fail:async(_lease,reason)=>assert.fail(reason),
  },lease,{name:'openai',queueVision:true,async run({user,system,schema}) {
    calls++;
    assert.match(system,/goalAssignment protocol 1/);
    assert.ok(schema.required.includes('goalAssignment'));
    assert.ok(schema.properties.subjects.items.properties.notebookSetup.required.includes('goal'));
    assert.ok(user.includes(goal));
    assert.ok(user.includes('listeningLanguages'));
    if (domain) {
      assert.ok(user.includes(clinicFacts));
      assert.doesNotMatch(user,/UNPUBLISHED_|REMOVED_/);
      assert.deepEqual(context.knowledge.notes.map(note=>note.id),['fixture-domain-note']);
    }
    return {json:result,usage:result.usage};
  }});
  assert.equal(processed.status,'succeeded',JSON.stringify(processed));
  assert.equal(calls,1);
  assert.deepEqual({...db.sqlite.prepare('SELECT goal,opening_brief FROM subjects WHERE id=?').get(created.id)},{goal:preservesManual ? goal : profile,opening_brief:goal});
  const savedProfile=db.sqlite.prepare('SELECT profile_text,profile_auto_assessment FROM subjects WHERE id=?').get(created.id);
  if(domain)assert.equal(savedProfile.profile_text,null,'dormant storage produces no protected profile');
  else if(shared&&scenarioType!=='shared-owner') {
    assert.equal(savedProfile.profile_text,null,'no stranded private draft');
    assert.equal(savedProfile.profile_auto_assessment,null);
  } else if(preservesManual)assert.equal(savedProfile.profile_text,goal,'including manual A→B→A');
  else{
    assert.match(savedProfile.profile_text,/Mục tiêu học:[\s\S]+Trình độ hiện tại:[\s\S]+Đánh giá gần đây:[\s\S]+Lưu ý riêng:/u);
    assert.ok(savedProfile.profile_text.includes(profile));
    assert.match(savedProfile.profile_auto_assessment,/Chưa có kết quả/);
  }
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
  const orphaned=structuredClone(snapshot);
  orphaned.tables.goal_assignments=[];
  orphaned.tables.ai_jobs=orphaned.tables.ai_jobs.filter(entry=>entry.assignment_protocol!==1);
  assert.throws(()=>buildRestoreSql(orphaned),/missing goal assignment/);
  const bogusAudio=structuredClone(snapshot);
  const changed=bogusAudio.tables.ai_jobs.find(entry=>entry.id===row.id);
  const fakeOutcome=JSON.parse(changed.outcome);
  fakeOutcome.goalAssignment.delivery.audioRefs=[['fake','missing-f','missing-m']];
  changed.outcome=JSON.stringify(fakeOutcome);
  assert.throws(()=>buildRestoreSql(bogusAudio),/invalid goal assignment/);
  corrupt.tables.goal_assignments=[];
  assert.throws(()=>buildRestoreSql(corrupt),/missing goal assignment/);
  restored.sqlite.exec(buildRestoreSql(snapshot));
  assert.equal(restored.sqlite.prepare('SELECT profile_edited FROM subjects WHERE id=?').get(created.id).profile_edited,Number(preservesManual));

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
  // The writer flag selects entire profiles, not individual notebooks. Seed a
  // second synthetic learner with an otherwise eligible legacy notebook and
  // drive the same scheduler; a saved receipt for the pilot cannot opt it in.
  const excludedSubject = 'sub_05400000000000000999';
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Đối chứng thử','skill','active',?,'AI',1,'language','de-DE',?,'t','t')`).run(excludedSubject,otherLearner,languageGoal,otherLearner);
  const env = {GOAL_ASSIGNMENT_WRITER: JSON.stringify({fromDay:day,learnerIds:[learner]}),OPENAI_ENABLED:'true'};
  const manualId = 'c0d0e0f0-0102-4030-8040-111213141516';
  await beginDailyCron(db,env,now);
  const [daily,manual] = await Promise.all([
    requestGoalDailyPlan(db,env,learner,target,now),createManualPlan(db,env,learner,manualId,target,now,true),queueDaily(db,env,now),
  ]);
  assert.equal(daily.id,manual.id);
  const outside = db.sqlite.prepare(`SELECT assignment_protocol,language_plan FROM ai_jobs
    WHERE learner_id=? AND subject_id=? AND learning_day=? AND kind='plan' AND purpose='daily'`)
    .all(otherLearner,excludedSubject,day).map(row=>({...row}));
  assert.deepEqual(outside,[{assignment_protocol:0,language_plan:1}]);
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

function readingResult(context, skill, label) {
  const result=laterResult(context,skill,label);
  const lesson=result.subjects[0].primaryLesson;
  lesson.template='reading';
  lesson.sheet=null;
  lesson.sections=[{heading:'Mitteilung der Stadtbibliothek',text:libraryFacts}];
  lesson.output='Die Rückmeldefrist und die passenden Ersatztermine nennen.';
  lesson.stages=[{stage:'read',itemIds:[]},{stage:'analyze',itemIds:lesson.items.map(item=>item.id)}];
  const questions=[
    ['Welcher Termin wird verlegt?','Mittwoch, 14 Uhr.'],
    ['Wann ist am Freitag ein Termin frei?','Am Freitag um 10 Uhr.'],
    ['Wann ist am Montag ein Termin frei?','Am Montag um 16 Uhr.'],
    ['Bis wann soll man der Bibliothek antworten?','Bis Donnerstag.'],
    ['Welches Angebot passt, wenn Sie nur nachmittags kommen können?','Montag um 16 Uhr.'],
  ];
  for (const [index,item] of lesson.items.entries()) {
    item.prompt=label+' · '+questions[index][0];
    item.solution=questions[index][1];
    item.rubric=[{criterion:readCriterion,points:2,skill},{criterion:'Passendes Detail aus der Mitteilung',points:1,skill}];
  }
  for(const entry of result.goalAssignment.scenario.steps.flatMap(step=>step.items)) {
    entry.modality='read';
    entry.competency='read';
  }
  result.goalAssignment.scenario.sourceIds=['fixture-library-source'];
  result.goalAssignment.scenario.situation=libraryFacts;
  result.goalAssignment.scenario.output=lesson.output;
  return result;
}

test('W2 writing floor handles normalized symbols and short multilingual answers', () => {
  const numeric = [
    '1 000 kg', '1.000 kg', 'x²', 'x² + 2x = 3', '3x + 2y = 7', '2xy = 6', '18 km/h', '22㎏!',
    'sin(x) = 0,5', '20 °C', '12 μg ⋅ 2 = 24 μg', '3 m/s² − 2 m/s² = 1 m/s²', 'kg × kg',
    'x/y', 'x = 12 kg', '5 min', '72', 'Ja.', '12 µg', 'sqrt(4) = 2', '20 mph',
    'Wh', '10 kWh', '1 MWh / 1 kWh', '10 KWH', '10 kwh', '90 mmHg', '90 MMHG', '95 kPa',
    '95 KPA', '2 mAh', '20 kVA', '4 kNm', '5 kg·m/s²', '3 mg/kg/min', '10 KWH + ABS(-3) J',
    '1.5 kcal/mol', '5000 BTU/h', '2 mEq/L', '100 MCG/ML', 'SIN(x) + TAN(y)', '10 ＫＷＨ', 'MWH/KWH', '1e3 KWH',
    'kcal', 'mcg', '500 kcal', '100 mcg', 'KCAL', 'MCG', 'kcal / mcg', 'kcal mcg', 'ppm', 'Torr',
    '120 bpm', 'SpO2 98%', 'HbA1c 7%', 'pH 7.4', '60 FPS', '100 µL/min', 'mmHg',
    '120 qzx', '120 bpm, SpO₂ 98%', '120 bpm / 60 FPS', 'SpO2: 98 %', 'ABC-12 98%', '120-bpm',
    '120 beats/min', 'beats/min', '120 beats per minute', '12 pulses/second', '3 METs', 'METs', 'aT 8', 'AT 8',
  ];
  const writing = [
    '8 passt.', '10/12 passt mir gut.', 'Es sind 22 kg.', 'Danke!', 'Vielen Dank!', '好', '谢谢',
    'Es dauert 5 min.', '12 kilograms', 'Tôi đến lúc 8 giờ.', 'Es geht.', 'ハ', '한', 'Na du!',
    'Es sind 10 kWh.', 'Der Druck liegt bei 95 kPa.', '用电 10 KWH。', '8 ça va.', 'Was?',
    'Sie', 'das', 'Das.', 'Das sind 500 kcal.', 'Es enthält 100 mcg.',
    'Um 8 Uhr.', '8 Uhr.', '8 ist ok.', 'Bis 8:30!', 'At 8:30, please.', '8:30 — danke!',
    'Yes, 8.', 'The screen runs at 60 FPS.', 'Gemessen wurden 120 bpm und 98 %.', '好，98%。',
    'Bis 8!', 'Bus 8.', 'May 5.', 'Day 3.', 'BUS 8.', 'Dry 8.', 'abc 120',
    'At 8.', 'At 8:30.', 'The monitor shows 120 beats/min.', 'I reached 3 METs.', '120 beats', '3 mets', 'IDs ok.',
  ];
  for (const answer of numeric) assert.equal(hasLanguageExpression(answer), false, answer);
  for (const answer of writing) assert.equal(hasLanguageExpression(answer), true, answer);
});

for (const [symbolicAnswer, writtenAnswer, ambiguousAnswer = 'abc 120'] of [
  ['kcal','Sie'], ['mcg','das'], ['10 kWh','8 passt.'],
  ['120 bpm','Danke!'], ['SpO2 98%','Um 8 Uhr.'],
  ['120 bpm','Bis 8!'], ['SpO2 98%','Bus 8.'], ['60 FPS','May 5.'], ['120 qzx','Day 3.'],
  ['120 beats/min','At 8.','120 beats'], ['3 METs','At 8.','3 mets'],
]) test(`W2 authoring, grades and recall distinguish "${symbolicAnswer}" from "${writtenAnswer}"`, async t => {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  const target = 'sub_05400000000000000006';
  const skills = Array.from({length:6}, (_, i) => 'sk_fixtureWriting' + (i + 1));
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,created_by,created_at,updated_at)
    VALUES(?,?,'Lịch thử viết','skill','active',?,'AI',1,?,'t','t')`).run(target,learner,languageGoal,learner);
  for (const [i, skill] of skills.entries()) db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,?,'Xác nhận lịch','active','user','t','t')`).run(skill,target,learner,'writing-' + i);
  const env = {...writer, OPENAI_ENABLED:'true', OPENAI_API_KEY:'synthetic-no-provider', AI_QUEUE:{send:async()=>{}}};
  const {id} = await requestGoalDailyPlan(db,env,learner,target,now);
  const [lease] = await leaseJobs(db,client,{...leaseInput,jobId:id},'test',now);
  const context = JSON.parse((await readJob(db,id)).context_snapshot);
  const result = laterResult(context,skills[0],'Lịch thử viết');
  const authored = result.subjects[0].primaryLesson;
  const mappings = result.goalAssignment.scenario.steps.flatMap(step => step.items);
  async function runModelFixture(lease, snapshot, apply, body) {
    let committed;
    const processed = await processJob({
      context:async()=>snapshot, heartbeat:async()=>({}),
      state:async jobId=>{
        const row = await readJob(db,jobId);
        return {status:row.status,outcome:row.outcome&&JSON.parse(row.outcome),resultHash:row.result_hash};
      },
      async result(_lease, payload, dry) {
        const response = await apply(payload,dry);
        if (!dry) committed = response;
        return {status:response.status,body:response};
      },
      fail:async(_lease,reason)=>assert.fail(reason),
    },lease,{name:'openai',queueVision:true,run:async()=>({json:body,usage:body.usage})});
    assert.equal(processed.status,'succeeded',JSON.stringify(processed));
    return committed;
  }
  for (const [i,item] of authored.items.entries()) {
    item.skills = [skills[i]];
    for (const criterion of item.rubric) criterion.skill = skills[i];
    mappings[i].skill = skills[i];
  }
  authored.targetSkills = skills.slice(0, 5);
  const apply = (body,dry=false) => applyResult(db,client,id,lease.leaseToken,body,dry,now);
  const [number,german,chinese,zero,domain] = authored.items;
  for (const solution of [symbolicAnswer,'1 000 kg','12 kg + 10 kg = 22 kg','x² + 2x = 3','1 MWh / 1 kWh','90 MMHG']) {
    number.solution = solution;
    const invalid = await apply(result,true);
    assert.equal(invalid.status,422,JSON.stringify(invalid));
    assert.ok(invalid.errors.some(issue => issue.code==='goal_evidence' && issue.message.includes(number.id)));
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM goal_assignments').get().n,0);
  german.solution = writtenAnswer;
  chinese.solution = '好';
  number.solution = 'Es sind 10 kWh.';
  domain.solution = symbolicAnswer;
  mappings[4].modality = 'domain';
  delete mappings[4].competency;
  const applied = await runModelFixture(lease,context,apply,result);
  assert.equal(applied.status,200,JSON.stringify(applied));
  const {lessonId} = applied.outcome.goalAssignment.delivery;
  assert.deepEqual((await apply(result)).outcome,applied.outcome);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM goal_assignments').get().n,1);

  const grader = {...client,purposes:['submission','recheck'],scopes:['jobs:assess']};
  async function assessment(jobId, date) {
    const [lease] = await leaseJobs(db,grader,{...leaseInput,kinds:['assess'],jobId},'test',date);
    const snapshot = JSON.parse((await readJob(db,jobId)).context_snapshot);
    return {
      snapshot, lease,
      body:{contract:'assess-result/1',contextHash:snapshot.contextHash,summary:'Nhận xét thử',grades:[],
        diagnosis:[],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null,usage:result.usage},
      apply:(body,dry=false) => applyResult(db,grader,jobId,lease.leaseToken,body,dry,date),
    };
  }
  async function submit(id, answers, date) {
    db.setSqlClock(date);
    const sub = await submitLesson(db,learner,id,parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:0,
      answers:Object.fromEntries(Object.entries(answers).map(([itemId,answer]) => [itemId,{answer}]))}),date);
    await recoverAssessmentHandoff(db,env,date);
    const {ai_job_id} = db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(sub.id);
    assert.ok(ai_job_id, JSON.stringify(db.sqlite.prepare('SELECT * FROM assessment_work WHERE submission_id=?').get(sub.id)));
    return assessment(ai_job_id,date);
  }
  function grade(attempt, points) {
    const max = attempt.rubric.reduce((sum,rule) => sum + rule.points,0);
    const total = points.reduce((sum,value) => sum + value,0);
    return {attemptId:attempt.attemptId,result:total===max?'correct':total===0?'incorrect':'partial',score:total/max,
      rubricScores:attempt.rubric.map((rule,i) => ({criterion:rule.criterion,points:points[i],max:rule.points})),
      feedback:'Ví dụ trong lời phê: Danke!',correction:attempt.solution,errors:[],checkItem:null};
  }
  const submission = await submit(lessonId,{
    [number.id]:symbolicAnswer,[german.id]:writtenAnswer,[chinese.id]:'好',[zero.id]:ambiguousAnswer,[domain.id]:'Es sind 22 kg.',
  },now);
  const pointsByItem = {[chinese.id]:[0,0],[zero.id]:[0,1]};
  submission.body.grades = submission.snapshot.attempts.map(a => grade(a,pointsByItem[a.itemId] ?? [2,1]));
  const forged = structuredClone(submission.body);
  const numericAttempt = submission.snapshot.attempts.find(a => a.itemId===number.id);
  assert.equal(db.sqlite.prepare('SELECT answer FROM attempts WHERE id=?').get(numericAttempt.attemptId).answer,symbolicAnswer);
  const numericGrade = forged.grades.find(g => g.attemptId===numericAttempt.attemptId);
  numericGrade.rubricScores[0].languageExpression = true;
  assert.equal((await submission.apply(forged,true)).status,422);
  delete numericGrade.rubricScores[0].languageExpression;
  numericGrade.errors.push({skillId:skills[0],label:'Bằng chứng giả',category:'extra',evidence:'Danke!'});
  const inventedQuote = await submission.apply(forged,true);
  assert.equal(inventedQuote.status,422);
  assert.ok(inventedQuote.errors.some(issue => issue.path.endsWith('/errors')));
  const saved = await runModelFixture(submission.lease,submission.snapshot,submission.apply,submission.body);
  assert.equal(saved.status,200,JSON.stringify(saved));
  const gradeRow = id => db.sqlite.prepare(`SELECT g.* FROM attempts a JOIN grades g ON g.id=a.current_grade_id
    WHERE a.lesson_id=? AND a.item_id=?`).get(lessonId,id);
  const marker = row => JSON.parse(row.rubric_scores).find(r => r.criterion===writeCriterion).languageExpression;
  const originalGrades = authored.items.map(item => gradeRow(item.id));
  assert.deepEqual(JSON.parse(originalGrades[0].rubric_scores),submission.body.grades[0].rubricScores);
  assert.deepEqual(originalGrades.map(r => [r.result,r.score,marker(r)]),[
    ['correct',1,undefined],['correct',1,true],['incorrect',0,undefined],['partial',1/3,undefined],['correct',1,undefined],
  ]);
  assert.deepEqual((await submission.apply(submission.body)).outcome,saved.outcome);
  assert.deepEqual(authored.items.map(item => gradeRow(item.id)),originalGrades);
  for (const row of originalGrades) {
    const criterion = JSON.parse(row.rubric_scores).find(r => r.criterion!==writeCriterion);
    assert.equal(criterion.languageExpression,undefined);
  }
  await completeLesson(db,learner,lessonId,true,(await readLessonV2(db,learner,lessonId)).updated,now);
  const tomorrow = addDays(day,1);
  const makeDue = () => db.sqlite.prepare('UPDATE skill_states SET next_review_day=? WHERE subject_id=?').run(tomorrow,target);
  makeDue();
  const recall = async skill => {
    const row = await dueGoalRecall(db,learner,target,tomorrow,[skill],['write']);
    return row && {...row};
  };
  const coverage = async skill => (await readLanguageCoverage(db,learner,target,tomorrow,[skill])).find(row => row.skill==='write');
  for (const [i,skill] of skills.slice(0,5).entries()) {
    const expected = i===1;
    assert.equal((await coverage(skill)).offered,Number(i!==4));
    assert.equal((await coverage(skill)).independent,Number(expected));
    assert.deepEqual(await recall(skill),expected ? {skillId:skill,lane:'write'} : null);
  }

  for (const [item,revisedPoints,expectedMarker] of [[number,[2,0],undefined],[chinese,[2,1],true]]) {
    const original = gradeRow(item.id);
    const dispute = await createDispute(db,{},learner,learner,original.attempt_id,
      {reason:'feedback_wrong',message:'Xin xem lại.',recheck:true},now);
    assert.equal(dispute.status,'rechecking');
    const recheck = await assessment(dispute.jobId,now);
    recheck.body.grades = [grade(recheck.snapshot.attempts[0],revisedPoints)];
    recheck.body.recheckDecision = {decision:'overturned',explanation:'Xem lại tiêu chí.'};
    const revised = await recheck.apply(recheck.body);
    assert.equal(revised.status,200,JSON.stringify(revised));
    const current = gradeRow(item.id);
    assert.equal(marker(current),expectedMarker);
    assert.equal(current.score,recheck.body.grades[0].score);
    assert.deepEqual((await recheck.apply(recheck.body)).outcome,revised.outcome);
    assert.deepEqual({...db.sqlite.prepare('SELECT * FROM grades WHERE id=?').get(original.id)},
      {...original,superseded_by:current.id});
  }
  makeDue();
  assert.equal((await coverage(skills[0])).independent,0);
  assert.deepEqual(await recall(skills[2]),{skillId:skills[2],lane:'write'});
  assert.equal((await coverage(skills[2])).independent,1);

  // An old Goal grade has no marker. No historical points are inferred from its answer.
  const historic = originalGrades[1];
  db.sqlite.prepare("UPDATE grades SET rubric_scores=json_remove(rubric_scores,'$[0].languageExpression') WHERE id=?").run(historic.id);
  const historicRow = gradeRow(german.id);
  assert.equal(historicRow.score,1);
  assert.equal((await coverage(skills[1])).offered,1);
  assert.equal((await coverage(skills[1])).independent,0);
  assert.equal(await recall(skills[1]),null);
  assert.deepEqual((await submission.apply(submission.body)).outcome,saved.outcome);
  assert.deepEqual(gradeRow(german.id),historicRow);

  // A prior legacy write lane in the same notebook retains its v1 recall eligibility.
  const priorDay = addDays(day,-1), priorDate = new Date(priorDay + 'T08:00:00Z');
  const legacySkill = skills[5];
  const legacy = structuredClone(authored);
  legacy.items = legacy.items.slice(0,3);
  legacy.targetSkills = [legacySkill];
  for (const item of legacy.items) {
    item.skills = [legacySkill];
    for (const criterion of item.rubric) criterion.skill = legacySkill;
  }
  legacy.stages.at(-1).itemIds = legacy.items.map(item => item.id);
  const legacyId = await insertLessonV2(db,{lesson:legacy,learnerId:learner,subjectId:target,day:priorDay,now:priorDate});
  db.sqlite.prepare("UPDATE learning_lessons SET language_skill='write' WHERE id=?").run(legacyId);
  const legacySubmissionTime = new Date(+now + 15 * 60 * 1000);
  const old = await submit(legacyId,Object.fromEntries(legacy.items.map(item => [item.id,symbolicAnswer])),legacySubmissionTime);
  old.body.grades = old.snapshot.attempts.map(a => grade(a,[2,1]));
  const oldApplied = await old.apply(old.body);
  assert.equal(oldApplied.status,200,JSON.stringify(oldApplied));
  for (const id of oldApplied.outcome.gradeIds) {
    const row = db.sqlite.prepare('SELECT * FROM grades WHERE id=?').get(id);
    assert.equal(row.score,1);
    assert.equal(marker(row),undefined);
  }
  await completeLesson(db,learner,legacyId,true,(await readLessonV2(db,learner,legacyId)).updated,legacySubmissionTime);
  makeDue();
  assert.deepEqual(await recall(legacySkill),{skillId:legacySkill,lane:'write'});
  assert.deepEqual({...await dueLanguageRecall(db,learner,target,tomorrow,['write'])},{skillId:legacySkill,lane:'write'});
});

test('seven actual prospective daily receipts rotate eligible text competencies despite repetitive author preference',async t=>{
  const db=memoryDb(); t.after(()=>db.sqlite.close()); seedHistorical(db);
  const target='sub_05400000000000000005', skill='sk_fixtureRotation';
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,created_by,created_at,updated_at)
    VALUES(?,?,'Lịch thử có văn bản','skill','active',?,'AI',1,?,'t','t')`).run(target,learner,languageGoal,learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'rotation','Hiểu và xác nhận lịch','active','user','t','t')`).run(skill,target,learner);
  seedLibrarySource(db,target);
  const selected=[];
  for (let index=0; index<7; index++) {
    const learningDay=addDays(day,index);
    const date=new Date(learningDay+'T08:00:00Z');
    const {id}=await requestGoalDailyPlan(db,{...writer,OPENAI_ENABLED:'true'},learner,target,date);
    const [lease]=await leaseJobs(db,client,{...leaseInput,jobId:id},'test',date);
    const context=JSON.parse((await readJob(db,id)).context_snapshot);
    assert.deepEqual(context.goalAssignment.languageOpportunities,['read','write']);
    const [priority]=context.goalAssignment.practicePreference;
    if(index===0) assert.deepEqual(context.goalAssignment.practicePreference.map(row=>[row.modality,row.offered]),[['read',0],['write',0]]);
    const label='Stadtbibliothek '+learningDay;
    const alwaysWrite=laterResult(context,skill,label);
    const apply=(body,dry)=>applyResult(db,client,id,lease.leaseToken,body,dry,date);
    const proposed=await apply(alwaysWrite,true);
    if(priority.modality==='read') {
      assert.ok(proposed.errors.some(issue=>issue.code==='goal_rotation'),JSON.stringify(proposed));
      const disguised=structuredClone(alwaysWrite);
      for(const entry of disguised.goalAssignment.scenario.steps.flatMap(step=>step.items)) {
        entry.modality='domain';
        delete entry.competency;
      }
      assert.ok((await apply(disguised,true)).errors.some(issue=>issue.code==='goal_rotation'));
    } else assert.equal(proposed.status,200,JSON.stringify(proposed));
    const actual=priority.modality==='read' ? readingResult(context,skill,label) : alwaysWrite;
    const diagnostics=[];
    const processed=await processJob({
      context:async()=>context, heartbeat:async()=>({}),
      state:async()=>{const saved=await readJob(db,id);return {status:saved.status,outcome:saved.outcome&&JSON.parse(saved.outcome)};},
      result:async(_lease,body,dry)=>{const response=await apply(body,dry);return {status:response.status,body:response};},
      fail:async(_lease,reason)=>assert.fail(reason+' '+JSON.stringify(diagnostics)),
    },lease,{name:'openai',queueVision:true,async run({user}) {
      assert.ok(user.includes(libraryFacts));
      return {json:actual,usage:actual.usage};
    }},{log:event=>diagnostics.push(event)});
    assert.equal(processed.status,'succeeded',JSON.stringify(processed));
    const {lessonIds:[delivered]}=await readGoalDailyPlan(db,learner,target,learningDay);
    const saved=await readLessonV2(db,learner,delivered);
    selected.push(priority.modality);
    assert.equal(saved.sources.length,Number(priority.modality==='read'));
    await completeLesson(db,learner,delivered,true,saved.updated,date);
  }
  assert.deepEqual(selected,['read','write','read','write','read','write','read']);
  const coverage=await readLanguageCoverage(db,learner,target,addDays(day,7));
  assert.deepEqual(coverage.map(row=>[row.skill,row.offered,row.independent]),[['read',4,0],['write',3,0],['listen',0,0],['speak',0,0]]);
});

test('built-in goal queue accepts text or rejects injected audio without leaving the author endpoint',async t=>{
  const {consumeOpenAi}=await import('../build/openai-queue.ts');
  t.mock.timers.enable({apis:['Date'],now});
  const db=memoryDb(); t.after(()=>db.sqlite.close()); seedHistorical(db);
  db.setSqlClock(now);
  for(const media of [false,true]) {
    const notebook=await openNotebook(db,writer,learner,learner,parseSubjectInput({
      title:media?'Mẫu âm thanh bị từ chối':'Mẫu chỉ dùng văn bản',goal:languageGoal,
    }),now);
    const id=db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(notebook.id).id;
    const fetches=[];
    const failures=[];
    let acknowledgments=0;
    const bucket={
      head:async()=>assert.fail('unexpected audio asset verification'),
      put:async()=>assert.fail('unexpected audio asset write'),
    };
    const env={...writer,DB:db,UPLOADS:bucket,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',
      OPENAI_REALTIME_TTS_SUBJECT_IDS:notebook.id,OPENAI_TTS_SUBJECT_IDS:notebook.id,SPEAKING_ENABLED:'false'};
    await consumeOpenAi({messages:[{body:{jobId:id},ack:()=>acknowledgments++,retry:()=>assert.fail('unexpected transport retry')}]},
      env,()=> 'Synthetic lesson prompt',async(url,request)=>{
        fetches.push(new URL(url).pathname);
        assert.equal(new URL(url).pathname,'/v1/responses');
        const context=JSON.parse((await readJob(db,id)).context_snapshot);
        assert.equal(context.tts,undefined);
        assert.deepEqual(context.goalAssignment.listeningLanguages,[]);
        assert.equal(context.languagePlan,undefined);
        const body=JSON.parse(request.body);
        const schema=JSON.stringify(body.text.format.schema);
        if (/"audio"|"listeningLocale"|"speakingTopic"/.test(schema)) failures.push('media field in authored schema');
        const result=openingResult(context,false);
        if (media) result.subjects[0].primaryLesson.items[0].audio={lang:'de-DE',rate:0.8,maxPlays:2,transcript:'after_answer',
          lines:[{speaker:'a',text:'Fiktive Audioeinschleusung.'}]};
        return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
      });
    const saved=await readJob(db,id);
    assert.deepEqual(fetches,['/v1/responses']);
    assert.deepEqual(failures,[]);
    assert.equal(acknowledgments,1);
    assert.equal(saved.openai_calls,1);
    assert.equal(saved.speech_calls,0);
    assert.equal(saved.status,media?'failed':'succeeded',saved.error);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE subject_id=?').get(notebook.id).n,media?0:1);
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM audio_assets').get().n,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_history').get().n,0);
});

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
  assert.deepEqual(context.goalAssignment.listeningLanguages,[]);
  assert.equal(context.tts,undefined);
  const result=laterResult(context,skills[0],'Tìm giờ hẹn');
  const historic=structuredClone(result);
  const refs=[];
  for(const [index,mapping] of historic.goalAssignment.scenario.steps.flatMap(step=>step.items).entries()) {
    const item=historic.subjects[0].primaryLesson.items[index];
    item.skills=[skills[index]];
    for(const criterion of item.rubric) criterion.skill=skills[index];
    mapping.skill=skills[index];
    result.subjects[0].primaryLesson.items[index]=structuredClone(item);
    result.goalAssignment.scenario.steps.flatMap(step=>step.items)[index].skill=skills[index];
    if(index>=3) continue;
    const audio={lang:'de-DE',rate:0.8,maxPlays:2,transcript:'after_answer',lines:[{speaker:'a',text:'Am Freitag ist die Bibliothek offen.'}]};
    item.audio=audio; mapping.modality='listen'; delete mapping.competency;
    refs.push([item.id,...await Promise.all(['f','m'].map(async voice=>(await audioVariant(audio,voices,voice)).hash))]);
  }
  const rejected=await applyResult(db,client,started.id,lease.leaseToken,historic,true,now,undefined,
    {head:async()=>assert.fail('audio store must not be used by new goal work')});
  assert.ok(rejected.errors.some(issue=>issue.code==='goal_audio'));
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET speech_calls=speech_calls+1 WHERE id=?").run(started.id).changes,0);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM audio_assets").get().n,0);
  const applied=await applyResult(db,client,started.id,lease.leaseToken,result,false,now);
  assert.equal(applied.status,200,JSON.stringify(applied));
  const {lessonId}=applied.outcome.goalAssignment.delivery;
  assert.deepEqual(applied.outcome.goalAssignment.delivery.audioRefs,[]);
  // Recreate a historical artifact as persisted by the pre-fence writer, without invoking speech.
  const snapshot=await createBackup(db,learner,now);
  const historicalMetadata=snapshot.tables.goal_assignments.find(entry=>entry.lesson_id===lessonId);
  const meta=JSON.parse(historicalMetadata.metadata);
  const items=historic.subjects[0].primaryLesson.items;
  for(const [index,[id,f,m]] of refs.entries()) {
    const row=snapshot.tables.lesson_items.find(entry=>entry.lesson_id===lessonId&&entry.item_id===id);
    const audio={...items[index].audio,hashF:f,hashM:m,durationMs:1000};
    Object.assign(row,{stimulus:'audio',audio_hash_f:f,audio_hash_m:m,payload:JSON.stringify({...items[index],audio})});
    items[index].audio=audio;
    for(const hash of [f,m]) if(!snapshot.tables.audio_assets.some(asset=>asset.hash===hash))
      snapshot.tables.audio_assets.push({hash,lang:'de-DE',rate:0.8,voices:'{}',duration_ms:1000,bytes:12,
        r2_key:'audio/'+hash+'.aac',created_job_id:started.id,created_at:now.toISOString()});
  }
  for(const [index,item] of meta.steps.flatMap(step=>step.items).entries()) if(index<refs.length) {
    item.modality='listen';
    delete item.competency;
  }
  historicalMetadata.metadata=JSON.stringify(meta);
  historicalMetadata.metadata_hash=await sha256Hex(historicalMetadata.metadata);
  const historicalJob=snapshot.tables.ai_jobs.find(entry=>entry.id===started.id);
  const historicalOutcome=JSON.parse(historicalJob.outcome);
  Object.assign(historicalOutcome.goalAssignment.delivery,{audioRefs:refs,metadataHash:historicalMetadata.metadata_hash});
  historicalJob.outcome=JSON.stringify(historicalOutcome);
  const historicalLesson=snapshot.tables.learning_lessons.find(entry=>entry.id===lessonId);
  historicalLesson.payload=JSON.stringify({...JSON.parse(historicalLesson.payload),items});
  for(const damage of [
    rows=>rows.pop(),
    rows=>{rows[0].r2_key='audio/missing.aac';},
    rows=>{rows[0].bytes=0;},
  ]) {
    const corrupted=structuredClone(snapshot);
    damage(corrupted.tables.audio_assets);
    assert.throws(()=>buildRestoreSql(corrupted),/invalid goal assignment/);
  }
  const restored=memoryDb(); t.after(()=>restored.sqlite.close());
  restored.sqlite.exec(buildRestoreSql(snapshot));
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  await recordListeningPlay(restored,learner,lessonId,'i1');
  await revealListening(restored,learner,lessonId,'i1','transcript');
  await recordListeningPlay(restored,learner,lessonId,'i3');
  const coverage = async targets => (await readLanguageCoverage(restored,learner,target,'2026-03-30',targets)).find(row=>row.skill==='listen');
  assert.equal((await coverage()).independent,0);
  await assert.rejects(submitLesson(restored,learner,lessonId,parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:0,
    answers:{i1:{answer:'Freitag'}}}),now),{status:400});
  const answers=Object.fromEntries(skills.map((_,index)=>['i'+(index+1),{answer:index===2?'Samstag':'Freitag'}]));
  const sub = await submitLesson(restored,learner,lessonId,parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:0,answers}),now);
  assert.deepEqual(restored.sqlite.prepare('SELECT item_id,support,stimulus FROM attempts WHERE lesson_id=? ORDER BY item_id LIMIT 3').all(lessonId).map(row=>Object.values(row)),
    [['i1','hint2','text'],['i2','none','text'],['i3','none','audio']]);
  assert.equal((await coverage()).independent,0);
  const grading=await queueSubmission(restored,{},learner,sub.id,now);
  const grader={...client,purposes:['submission'],scopes:['jobs:assess']};
  const [assess]=await leaseJobs(restored,grader,{...leaseInput,kinds:['assess'],jobId:grading.id},'test',now);
  const assessment=JSON.parse((await readJob(restored,grading.id)).context_snapshot);
  const graded=await applyResult(restored,grader,grading.id,assess.leaseToken,{contract:'assess-result/1',contextHash:assessment.contextHash,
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

async function addHistoricalJourney(db) {
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Lịch thử trước khi đổi hợp đồng','skill','active','language','de-DE',?,'t','t')`).run(journeyBook,learner,learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'appointment','Đổi lịch','active','user','t','t')`).run(skillId,journeyBook,learner);
  const oldDate=new Date('2026-03-28T08:00:00Z');
  const {id}=await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner,subjectId:journeyBook},oldDate);
  db.sqlite.prepare('UPDATE ai_jobs SET journey_version=1 WHERE id=?').run(id);
  grantVerifiedPlannerSpeaking(db,learner);
  const speaking=verifiedSpeakingPlanner;
  const [oldLease]=await leaseJobs(db,client,{...leaseInput,jobId:id,capabilities:[...capabilities,
    'language-plan-v1','language-journey-v1','language-scenario-v1']},'test',oldDate,speaking);
  const context=JSON.parse((await readJob(db,id)).context_snapshot);
  const topic=context.languagePlan.speakingTopic;
  const oldResult=journeyResult(context,[appointmentStep('write'),{type:'call',skill:'speak',label:'Xác nhận lịch hẹn khi gọi',scenario:topic}],
    {title:topic.title,goal:topic.goal,situation:topic.situation+' Bạn đang hẹn với Stadtbibliothek.'});
  const oldApplied=await applyResult(db,client,id,oldLease.leaseToken,oldResult,false,oldDate,undefined,undefined,[],{speaking});
  assert.equal(oldApplied.status,200,JSON.stringify(oldApplied));
  const {id:journeyId}=oldApplied.outcome.languagePlan.journey;
  const reader=(await readJourney(db,learner,journeyId,'2026-03-28',async()=>null)).steps[0].lessonId;
  await saveDraft(db,learner,reader,{revision:0,answers:{i1:{answer:'Kann ich den Termin verschieben?'}}},oldDate);
  await setJourneyStepDeferred(db,learner,journeyId,1,0,true,oldDate,'2026-03-28');
  return {journeyId,reader};
}

test('prepared goal result drains on workerd after a local restore with creation off',async t=>{
  const source=memoryDb(); t.after(()=>source.sqlite.close()); seedHistorical(source);
  const {journeyId,reader}=await addHistoricalJourney(source);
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
  const priorSubmission=await submitLesson(source,learner,previous,parseSubmission({
    clientSubmissionId:crypto.randomUUID(),draftRevision:0,answers:{i1:{answer:'Freitag'}},
  }),now);
  const priorAttempt=priorSubmission.attempts[0].id;
  const originalGrade=source.sqlite.prepare('SELECT current_grade_id FROM attempts WHERE id=?').get(priorAttempt).current_grade_id;
  assert.ok(originalGrade);
  const gradeBefore={...source.sqlite.prepare('SELECT * FROM grades WHERE id=?').get(originalGrade)};
  const disputed=await createDispute(source,{},learner,learner,priorAttempt,{reason:'feedback_wrong',message:'Ghi chú thử.',recheck:false},now);
  const prepared=await queuePreparedDaily(source,writer,learner,previous,now);
  assert.ok(prepared.id);
  const [lease]=await leaseJobs(source,client,{...leaseInput,jobId:prepared.id},'test',now);
  const context=JSON.parse((await readJob(source,prepared.id)).context_snapshot);
  // Legacy SQLite stored nested subquery arrays as escaped JSON strings.
  const frozen=JSON.parse(context.goalAssignment.priorEvidence);
  assert.ok(Array.isArray(frozen[5]) && Array.isArray(frozen[5][0][1]));
  const {assertDailyContext}=await import('../lib/ai-jobs/daily-context.ts');
  for(const stale of [false,true]) {
    const legacy=structuredClone(frozen);
    if(stale) legacy[5][0][1][1]='different-grade';
    legacy[5]=JSON.stringify(legacy[5].map(([id,attempt])=>[id,JSON.stringify(attempt)]));
    source.sqlite.exec('SAVEPOINT legacy_evidence');
    source.sqlite.prepare("UPDATE ai_jobs SET context_snapshot=json_set(context_snapshot,'$.goalAssignment.priorEvidence',?) WHERE id=?")
      .run(JSON.stringify(legacy),prepared.id);
    const check=assertDailyContext(source,await readJob(source,prepared.id));
    if(stale) await assert.rejects(check,{name:'DailyContextChanged'});
    else await check;
    source.sqlite.exec('ROLLBACK TO legacy_evidence; RELEASE legacy_evidence');
  }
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
  const corrupt=structuredClone(snapshot);
  const pending=corrupt.tables.prepared_daily_plans.find(row=>row.job_id===prepared.id);
  pending.result=JSON.stringify({...JSON.parse(pending.result),summary:'Thay đổi sau khi soạn'});
  assert.throws(()=>buildRestoreSql(corrupt),/invalid prepared goal assignment/);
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
  assert.equal(saved.status,'succeeded',JSON.stringify([saved.error,saved.outcome]));
  const delivered=JSON.parse(saved.outcome).goalAssignment.delivery.lessonId;
  assert.deepEqual((await readGoalDailyPlan(restored,learner,target,context.learningDay)).lessonIds,[delivered]);
  // The actual journal and alerts embed the same predicate as the readback.
  // A delayed snapshot can see this already-saved lesson; it is still assigned.
  const alertAt=new Date('2026-03-30T06:00:00Z');
  const lateSnapshot=JSON.stringify([{subjectId:target,learnerId:learner,eligible:true,previousPrimaryId:delivered}]);
  await restored.prepare("INSERT INTO daily_cron_runs(learning_day,scheduled_at,captured_at,status,snapshot) VALUES(?,?,?,'pending',?)")
    .bind(context.learningDay,next.toISOString(),new Date(Date.parse(saved.finished_at)+1000).toISOString(),lateSnapshot).run();
  assert.deepEqual((await readGoalDailyPlan(restored,learner,target,context.learningDay)).lessonIds,[delivered]);
  const {collectAlerts}=await import('../lib/alerts.ts');
  assert.equal((await collectAlerts(restored,{},alertAt)).some(row=>row.code.startsWith('nightly-')),false);
  const verified=await restored.prepare('SELECT status,outcome FROM daily_cron_runs WHERE learning_day=?')
    .bind(context.learningDay).first();
  assert.equal(verified.status,'verified');
  assert.deepEqual(JSON.parse(verified.outcome).subjects,[{subjectId:target,status:'assigned',lessonId:delivered}]);
  assert.equal(JSON.parse(saved.outcome).goalAssignment.protocol,1);
  assert.deepEqual(await restored.prepare('SELECT * FROM grades WHERE id=?').bind(originalGrade).first(),gradeBefore);
  assert.equal((await restored.prepare('SELECT status FROM disputes WHERE id=?').bind(disputed.id).first()).status,'open');
  const old=await readJourney(restored,learner,journeyId,'2026-03-28',async()=>null);
  assert.equal(old.steps[0].lessonId,reader);
  assert.equal(old.steps[1].state,'deferred');
  assert.equal((await readLessonV2(restored,learner,reader)).draft.i1.answer,'Kann ich den Termin verschieben?');
  const speak=(await readLanguageCoverage(restored,learner,journeyBook,'2026-03-30')).find(row=>row.skill==='speak');
  assert.deepEqual([speak.offered,speak.deferred,speak.independent,speak.supported],[1,1,0,0]);
  const answers=Object.fromEntries(result.subjects[0].primaryLesson.items.map(item=>[item.id,{answer:item.solution}]));
  const submitted=await submitLesson(restored,learner,delivered,parseSubmission({
    clientSubmissionId:crypto.randomUUID(),draftRevision:0,answers,
  }),next);
  assert.equal(submitted.attempts.length,5);
  await queueDaily(restored,{},new Date('2026-03-31T07:00:00Z'),[target]);
  assert.equal(await readGoalDailyPlan(restored,learner,target,'2026-03-31'),null);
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
  for(const step of result.goalAssignment.scenario.steps) for(const item of step.items) { item.modality='domain'; delete item.competency; }
  const [entry]=result.subjects;
  result.explorations=[{requestId:asked.id,subjectId:null,action:'assign',lesson:{...entry.primaryLesson,kind:'exploration'},reason:'Lên một lịch thử.'}];
  entry.primaryLesson=null; entry.action='no_action';
  const applied=await applyResult(db,client,id,lease.leaseToken,result,false,now);
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.deepEqual(applied.outcome.extraLessonIds,[applied.outcome.goalAssignment.delivery.lessonId]);
  assert.equal(db.sqlite.prepare('SELECT system_kind FROM subjects WHERE id=?').get(target).system_kind,'explore');
  assert.equal(db.sqlite.prepare('SELECT slot FROM learning_lessons WHERE subject_id=?').get(target).slot,'extra');
});

for (const [familyId,family] of Object.entries(transferPilotCases)) {
  for (const mode of ['spaced','confirmed','verified unconfirmed','uncertain unconfirmed','disabled at lease','other notebook','wrong owner','no consent','admin owner','wrong reason',
    'free form','partial then correct','wrong malformed wrong','ordinary fallback','stale before save','revoked before save','revoked in batch','missing receipt in batch','paused before save','no suitable lesson']) {
    test(`independent transfer for ${familyId} keeps evidence scoped (${mode})`,async t=>{
      const db=memoryDb({through:'0070'}); t.after(()=>db.sqlite.close()); seedHistorical(db);
      const agent=familyId==='agent-verification';
      const target=agent?'sub_05400000000000000120':'sub_05400000000000000121';
      const skill=agent?'sk_agentTransfer':'sk_fractionTransfer';
      db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,ai_enabled,
          learning_purpose,sensitivity,framework,level,created_by,created_at,updated_at)
        VALUES(?,?,?,'skill','active',?,1,'knowledge','normal',?,?,?,'t','t')`)
        .run(target,learner,family.title,family.objective,
          JSON.stringify({key:'custom',custom:family.framework,label:family.framework}),family.level,learner);
      db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
        VALUES(?,?,?,'synthetic-transfer',?,'active','user','t','t')`).run(skill,target,learner,family.title);
      for (let step=1;step<=5;step++) db.sqlite.prepare(`INSERT INTO roadmap_steps
        (id,learner_id,subject_id,ord,title,objective,skill_ids,band,status,origin,created_at,updated_at)
        VALUES(?,?,?,?,?,?,json_array(?),2,?,'user','t','t')`)
        .run(target+':s'+step,learner,target,step,family.title,family.objective,skill,step===1?'practising':'planned');
      for (const priorDay of ['2026-03-19','2026-03-20','2026-03-23']) {
        const prior=appointmentStep('write',{skill}).lesson;
        prior.items[0].prompt='Bài giả lập cũ yêu cầu ghi kết luận kèm một phép đối chiếu.';
        const oldLesson=await insertLessonV2(db,{learnerId:learner,subjectId:target,day:priorDay,lesson:prior});
        seedErrorEvidence(db,{learner,subject:target,skill,lessonId:oldLesson,itemId:'i1',day:priorDay,label:family.label});
        if (priorDay==='2026-03-19') {
          db.sqlite.prepare("UPDATE grades SET result='correct',score=1,errors='[]' WHERE id=?").run('grade:'+oldLesson);
        }
      }
      await recomputeSkill(db,learner,skill,now);
      const env={GOAL_ASSIGNMENT_WRITER:JSON.stringify({fromDay:day,learnerIds:[learner]}),OPENAI_ENABLED:'true',
        ENVIRONMENT:'staging',INDEPENDENT_TRANSFER_PILOT:'true',INDEPENDENT_TRANSFER_SUBJECT_ID:target,
        INDEPENDENT_TRANSFER_OWNER_ID:learner,INDEPENDENT_TRANSFER_ACTIVATION:'a'.repeat(32)};
      const pin=transferPilotPin(env,learner,target);
      assert.deepEqual(transferPilotPin({...env,ENVIRONMENT:'production'},learner,target),pin);
      assert.equal(transferPilotPin({...env,INDEPENDENT_TRANSFER_PILOT:undefined},learner,target),undefined);
      db.sqlite.prepare("INSERT OR IGNORE INTO learner_settings(user_id,daily_target_minutes,updated) VALUES(?,120,'t')").run(learner);
      if (mode==='admin owner') {
        // A household adult whose account row carries admin rights still opts in only as the signed-in owner.
        db.sqlite.prepare("UPDATE user SET role='admin' WHERE id=?").run(learner);
        const adult=db.sqlite.prepare('SELECT role FROM learner_settings WHERE user_id=?').get(learner).role;
        db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner);
        assert.equal(await readTransferPilotStatus(db,pin),undefined);
        db.sqlite.prepare('UPDATE learner_settings SET role=? WHERE user_id=?').run(adult,learner);
        assert.equal(transferPilotPin(env,otherLearner,target),undefined);
      }
      assert.equal((await readTransferPilotStatus(db,pin)).enabled,false);
      assert.equal(await readTransferConsent(db,pin),undefined);
      const signedIn = {sql:'1',params:[]};
      if (mode!=='no consent') {
        const before=await readTransferPilotStatus(db,pin);
        await assert.rejects(saveTransferPilotStatus(db,pin,before.revision,true,{sql:'0',params:[]}),{status:409});
        await saveTransferPilotStatus(db,pin,before.revision,true,signedIn);
        await assert.rejects(saveTransferPilotStatus(db,pin,before.revision,false,signedIn),{status:409});
        const rotated=transferPilotPin({...env,INDEPENDENT_TRANSFER_ACTIVATION:'b'.repeat(32)},learner,target);
        assert.equal(await readTransferConsent(db,rotated),undefined);
      }
      const consent=await readTransferConsent(db,pin);
      const candidateJob={kind:'plan',purpose:'daily',trigger:'scheduled',learner_id:learner,subject_id:target,
        language_plan:0,assignment_protocol:1,journey_version:0};
      const candidateSubject={subjectId:target,sensitivity:'normal',slot:{eligibleForPrimary:true}};
      assert.equal(await dueErrorRevisit(db,{...candidateJob,learning_day:day},candidateSubject,['domain'],[]),undefined);
      assert.equal(await dueErrorRevisit(db,{...candidateJob,learning_day:'2026-03-27'},candidateSubject,['domain'],[],consent),undefined);
      db.sqlite.prepare("UPDATE subjects SET sensitivity='clinical' WHERE id=?").run(target);
      assert.equal(await dueErrorRevisit(db,{...candidateJob,learning_day:day},candidateSubject,['domain'],[],consent),undefined);
      db.sqlite.prepare("UPDATE subjects SET sensitivity='normal',framework=? WHERE id=?")
        .run(JSON.stringify({key:'custom',custom:'Nội dung khác',label:family.framework}),target);
      assert.equal(await dueErrorRevisit(db,{...candidateJob,learning_day:day},candidateSubject,['domain'],[],consent),undefined);
      db.sqlite.prepare('UPDATE subjects SET framework=? WHERE id=?')
        .run(JSON.stringify({key:'custom',custom:family.framework,label:family.framework}),target);

      const choose=(targets=[skill])=>dueErrorRevisit(db,{...candidateJob,learning_day:day},candidateSubject,['domain'],targets,consent);
      assert.equal((await choose())?.skillId,mode==='no consent'?undefined:skill);
      assert.equal(await choose(['sk_other']),undefined);
      assert.equal(await choose([skill,'sk_other']),undefined);
      db.sqlite.prepare("INSERT INTO ai_subject_controls(subject_id,openai_enabled,updated_by,updated_at) VALUES(?,0,?,'t')").run(target,learner);
      assert.equal(await choose(),undefined);
      db.sqlite.prepare('UPDATE ai_subject_controls SET openai_enabled=1 WHERE subject_id=?').run(target);
      for (const exposure of ['verified','uncertain']) {
        db.sqlite.prepare("UPDATE attempts SET tutor_evidence=? WHERE subject_id=? AND day='2026-03-23'").run(exposure,target);
        assert.equal(await choose(),undefined);
      }
      db.sqlite.prepare("UPDATE attempts SET tutor_evidence='none' WHERE subject_id=?").run(target);
      if (mode==='disabled at lease') env.INDEPENDENT_TRANSFER_PILOT='false';
      if (mode==='other notebook') env.INDEPENDENT_TRANSFER_SUBJECT_ID='sub_other';
      if (mode==='wrong owner') env.INDEPENDENT_TRANSFER_OWNER_ID=otherLearner;

      for (const [index,lessonDay] of [day,'2026-04-03'].entries()) {
        if (index && ['wrong reason','free form','wrong malformed wrong','no suitable lesson'].includes(mode)) break;
        const at=new Date(lessonDay+'T08:00:00Z');
        db.setSqlClock(at);
        await queueDaily(db,env,at,[target]);
        const {id}=db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND learning_day=? AND purpose='daily'").get(target,lessonDay);
        const [lease]=await leaseJobs(db,client,{...leaseInput,jobId:id},'test',at,env);
        const context=JSON.parse((await readJob(db,id)).context_snapshot);
        if (['disabled at lease','other notebook','wrong owner','no consent'].includes(mode)) {
          assert.equal(context.errorRevisitTarget,undefined);
          assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
          break;
        }
        assert.equal(context.errorRevisitTarget?.reviewedCase,familyId);
        assert.equal(context.errorRevisitTarget.skillId,skill);
        assert.ok(!JSON.stringify(context).includes('a'.repeat(32)));
        assert.equal((await assertTransferRevisitCurrent(db,await readJob(db,id),env,context.errorRevisitTarget))?.subjectId,target);
        await assert.rejects(assertTransferRevisitCurrent(db,await readJob(db,id),{
          ...env,INDEPENDENT_TRANSFER_PILOT:undefined,
        },context.errorRevisitTarget),{status:409});
        const result=laterResult(context,skill,'Thực hành theo dữ kiện');
        if (mode==='no suitable lesson') {
          Object.assign(result.subjects[0],{action:'no_action',primaryLesson:null,progressSummary:'Đã thành thạo.'});
          result.goalAssignment.scenario=null;
          const skipped=await applyResult(db,client,id,lease.leaseToken,result,false,at,undefined,undefined,[],{speaking:env});
          assert.equal(skipped.status,200,JSON.stringify(skipped));
          assert.equal((await readJob(db,id)).status,'cancelled');
          assert.equal(skipped.outcome.errorRevisit.transferFamily,undefined);
          assert.equal(db.sqlite.prepare('SELECT progress_summary FROM subjects WHERE id=?').get(target).progress_summary,
            context.subjects[0].progressSummary);
          continue;
        }
        const lesson=result.subjects[0].primaryLesson;
        lesson.kind='remediation';
        lesson.level=family.level;
        lesson.sheet=family.sheet;
        for (const mapping of result.goalAssignment.scenario.steps.flatMap(step=>step.items)) {
          mapping.modality='domain';
          delete mapping.competency;
        }
        const last=lesson.items.at(-1), baseline=family.cases[0], variant=family.cases[index+1];
        Object.assign(last,{prompt:baseline.prompt,solution:baseline.solution,
          rubric:family.criteria.map(({criterion})=>({criterion,points:5,skill}))});
        const revoked=index===1 && ['revoked before save','revoked in batch'].includes(mode);
        const paused=index===1 && mode==='paused before save';
        const revoke=async()=>saveTransferPilotStatus(db,pin,(await readTransferPilotStatus(db,pin)).revision,false,signedIn);
        if (revoked && mode==='revoked before save') {
          await revoke();
          await assert.rejects(assertTransferRevisitCurrent(db,await readJob(db,id),env,context.errorRevisitTarget),{status:409});
        }
        const batch=db.batch;
        if (revoked && mode==='revoked in batch') {
          db.batch=async statements=>{
            if (statements.some(statement=>statement.params?.[0]?.endsWith?.(':error-revisit'))) {
              db.batch=batch;
              await revoke();
            }
            return batch(statements);
          };
        }
        const stale=index===1 && mode==='stale before save';
        const missingReceipt=index===1 && mode==='missing receipt in batch';
        if (missingReceipt) {
          db.batch=async statements=>{
            const verify=statements.find(statement=>statement.params?.[0]?.endsWith?.(':error-revisit:saved'));
            if (!verify) return batch(statements);
            db.batch=batch;
            assert.equal(verify.params.length,(verify.sql.match(/\?/g) ?? []).length);
            assert.deepEqual(verify.params.slice(-6,-2),[learner,target,consent.activation,consent.revision]);
            // D1 must abort this first batch if a transfer lesson got no exact receipt.
            await assert.rejects(batch(statements.filter(statement=>!statement.sql.startsWith('INSERT INTO lesson_error_revisits'))),/CHECK/);
            throw new Error('CHECK: synthetic missing receipt');
          };
        }
        const fallback=index===1 && (mode==='ordinary fallback' || paused || stale || revoked || missingReceipt);
        if (!fallback || paused || stale || revoked || missingReceipt) result.errorRevisit={itemId:last.id,prompt:variant.prompt,solution:variant.solution};
        if (stale) db.sqlite.prepare(`UPDATE grades SET result='correct',score=1,errors='[]'
          WHERE attempt_id IN (SELECT id FROM attempts WHERE subject_id=? AND day='2026-03-23')`).run(target);
        const saved=await applyResult(db,client,id,lease.leaseToken,result,false,at,undefined,undefined,[],
          {speaking:paused?{...env,INDEPENDENT_TRANSFER_PILOT:'false'}:env});
        assert.equal(saved.status,200,JSON.stringify(saved));
        if (paused || revoked) {
          assert.equal(saved.outcome.errorRevisit.reason,'paused');
          assert.equal((await readJob(db,id)).status,'cancelled');
          assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
          continue;
        }
        assert.equal(saved.outcome.errorRevisit.status,fallback?'skipped':'saved');
        assert.equal(saved.outcome.errorRevisit.transferFamily,fallback?undefined:familyId);
        assert.equal(saved.outcome.errorRevisit.witnessVersion,fallback?undefined:transferWitnessVersion);
        assert.equal((await readJob(db,id)).status,'succeeded');
        const {lessonId}=saved.outcome.goalAssignment.delivery;
        const view=await readLessonV2(db,learner,lessonId,undefined,true);
        assert.equal(view.tutorLocked,fallback?undefined:true);
        await assert.rejects(readLessonV2(db,'other-learner',lessonId), { status: 404 });
        assert.ok(!JSON.stringify(view).includes(variant.solution));
        if (!fallback) {
          assert.equal(view.items.at(-1).prompt,transferWitnessPrompt(familyId,variant.prompt));
          assert.equal(view.items.at(-1).rubric,undefined);
          assert.equal(view.items.at(-1).hintCount,0);
          assert.ok(view.items.at(-1).witness?.evidence);
          await assert.rejects(reveal(db,learner,lessonId,last.id,'solution'),/sau khi/);
          db.sqlite.prepare(`INSERT INTO tutor_turns(id,lesson_id,item_id,learner_id,question,status,created_at)
            VALUES(?,?,'i1',?,'Hỏi bài tự làm','queued',?)`)
            .run('tur_pilot_'+index,lessonId,learner,at.toISOString());
          assert.equal(await tutorContext(db,'tur_pilot_'+index),null);
          db.sqlite.prepare('DELETE FROM tutor_turns WHERE id=?').run('tur_pilot_'+index);
        } else {
          assert.ok(!view.items.some(item=>family.cases.some(entry=>entry.prompt===item.prompt)));
          assert.equal(saved.outcome.errorRevisit.reason,missingReceipt?'changed_during_write':stale?'incompatible_or_stale':'omitted');
        }

        const wrong=['wrong reason','wrong malformed wrong'].includes(mode) || (mode==='partial then correct' && index===0);
        const freeForm=mode==='free form';
        const [decision,basis] = familyId==='agent-verification'
          ? (index ? ['Bản đọc lại cho thấy thiếu mục','G21 2 3'] : ['Đủ căn cứ xác minh','K8 6 6'])
          : (index ? ['Thanh X','55 36'] : ['Nam','50 56']);
        const answer = freeForm ? variant.solution : JSON.stringify([decision, wrong
          ? (familyId==='agent-verification' ? 'K8 7 6' : '5 7') : basis]);
        const exposed=index===1 && mode==='confirmed';
        if (index===1 && (exposed || mode.endsWith('unconfirmed'))) {
          // Simulate previously stored help from the exact first-attempt slot.
          const evidence=mode==='uncertain unconfirmed'?'uncertain':'verified';
          db.sqlite.prepare(`INSERT INTO tutor_turns
            (id,lesson_id,item_id,learner_id,question,answer,status,created_at,evidence,after_attempt_id,confirmed_at)
            VALUES(?,?,?,?,'Dữ liệu thử','Chỉ dẫn đã lưu','answered',?,?,'',?)`)
            .run('tur_exposed',lessonId,last.id,learner,at.toISOString(),evidence,exposed?at.toISOString():null);
          if (!exposed) await assert.rejects(confirmTutorHelp(db,learner,lessonId,'tur_exposed'), {status:409});
        }
        const input=parseSubmission({
          clientSubmissionId:crypto.randomUUID(),draftRevision:0,
          answers:Object.fromEntries(view.items.map(item=>[item.id,{answer:item.id===last.id && !fallback
            ? answer : 'Câu trả lời thực hành giả lập.'}])),
        });
        const submission=await submitLesson(db,learner,lessonId,input,at);
        const observed=submission.attempts.find(attempt=>attempt.item_id===last.id);
        assert.equal(observed.support,exposed?'hint1':'none');
        if (!fallback) {
          assert.equal(observed.result,freeForm?'ungradable':wrong?'partial':'correct');
          const grade=db.sqlite.prepare('SELECT grader,rubric_scores FROM grades WHERE attempt_id=?').get(observed.id);
          assert.equal(grade.grader,'auto');
          assert.deepEqual(JSON.parse(grade.rubric_scores).map(row=>row.points),freeForm?[]:wrong?[1,0]:[1,1]);
          if (wrong || freeForm) {
            assert.ok(!observed.correction);
            assert.equal((await readLessonV2(db,learner,lessonId,new Set([last.id]))).items.at(-1).revealed.solution,undefined);
            await assert.rejects(reveal(db,learner,lessonId,last.id,'solution'),/sau khi/);
            if (wrong) {
              assert.match(observed.feedback, familyId==='agent-verification' ? /mã lượt và số dòng/ : /hai tích chéo/);
              assert.ok(!observed.feedback.includes(basis));
            }
          }
        }
        await recoverAssessmentHandoff(db,{...env,OPENAI_API_KEY:'synthetic-no-provider',AI_QUEUE:{send:async()=>{}}},at);
        const {ai_job_id:jobId}=db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(submission.id);
        const grader={...client,purposes:['submission'],scopes:['jobs:assess']};
        const [assessment]=await leaseJobs(db,grader,{...leaseInput,kinds:['assess'],jobId},'test',at);
        const snapshot=JSON.parse((await readJob(db,jobId)).context_snapshot);
        assert.equal(snapshot.attempts.some(attempt=>attempt.itemId===last.id),fallback);
        assert.ok(!JSON.stringify(snapshot).includes(variant.solution));
        const grades=snapshot.attempts.map(attempt=>({
            attemptId:attempt.attemptId,result:'correct',score:1,
            rubricScores:attempt.rubric.map(rule=>({criterion:rule.criterion,points:rule.points,max:rule.points})),
            feedback:'Đã chấm từng tiêu chí.',correction:attempt.solution,errors:[],checkItem:null,
          }));
        const body={contract:'assess-result/1',contextHash:snapshot.contextHash,grades,
          summary:'Đã thành thạo.',masteryProposals:[{
            skillId:skill,status:'demonstrated',reason:'Dựa vào bài vừa chấm.',evidenceAttemptIds:[snapshot.attempts[0].attemptId],
          }],diagnosis:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null,usage:result.usage};
        const applied=await applyResult(db,grader,jobId,assessment.leaseToken,body,false,at);
        assert.equal(applied.status,200,JSON.stringify(applied));
        assert.equal(applied.outcome.summary,'');
        const replay=await submitLesson(db,learner,lessonId,input,at);
        assert.equal(replay.id,submission.id);
        assert.deepEqual(replay.attempts.find(attempt=>attempt.item_id===last.id)?.result,
          fallback?'correct':observed.result);
        const evidence=await skillEvidence(db,learner,skill);
        assert.equal(evidence.length,freeForm?3:fallback || exposed?4:index+4);
        assert.equal(evidence.find(row=>row.id===observed.id)?.result,fallback || exposed || freeForm?undefined:wrong?'partial':'correct');
        const state=()=>db.sqlite.prepare('SELECT dim_retention,mastery FROM skill_states WHERE skill_id=?').get(skill);
        const expectedRetention=index && !fallback && !exposed && mode!=='partial then correct'?2:0;
        assert.equal(state().dim_retention,expectedRetention);
        if (mode==='wrong malformed wrong') {
          const savedGrade=()=>db.sqlite.prepare('SELECT * FROM grades WHERE attempt_id=?').get(observed.id);
          const originalGrade=savedGrade();
          const submitWitness=(answer,draftRevision)=>submitLesson(db,learner,lessonId,parseSubmission({
            clientSubmissionId:crypto.randomUUID(),draftRevision,
            answers:{...view.draft,[last.id]:{answer}},
          }),at);
          const malformedInput=parseSubmission({
            clientSubmissionId:crypto.randomUUID(),draftRevision:1,
            answers:{...view.draft,[last.id]:{answer:JSON.stringify([decision,''])}},
          });
          const malformed=await submitLesson(db,learner,lessonId,malformedInput,at);
          assert.equal(malformed.attempts[0].result,'ungradable');
          assert.equal((await submitLesson(db,learner,lessonId,malformedInput,at)).attempts[0].id,malformed.attempts[0].id);
          await assert.rejects(submitWitness(JSON.stringify([decision,basis]),1), {status:409});
          await assert.rejects(submitLesson(db,learner,lessonId,{
            ...malformedInput,answers:{...view.draft,[last.id]:{answer:JSON.stringify([decision,basis])}},
          },at), {status:409});
          await assert.rejects(reveal(db,learner,lessonId,last.id,'solution'),/sau khi/);
          const nextWrong=await submitWitness(JSON.stringify([decision,familyId==='agent-verification'?'K8 5 6':'5 8']),2);
          assert.equal(nextWrong.attempts[0].result,'partial');
          assert.equal(nextWrong.attempts[0].correction,variant.solution);
          const malformedAfter=await submitWitness(JSON.stringify([decision,'không đủ dữ kiện']),3);
          assert.equal(malformedAfter.attempts[0].result,'ungradable');
          assert.equal((await readLessonV2(db,learner,lessonId)).tutorLocked,undefined);
          assert.equal((await reveal(db,learner,lessonId,last.id,'solution')).solution,variant.solution);
          assert.deepEqual(savedGrade(),originalGrade);
          assert.ok(!(await skillEvidence(db,learner,skill)).some(row=>
            [malformed.attempts[0].id,nextWrong.attempts[0].id,malformedAfter.attempts[0].id].includes(row.id)));
        }
        assert.notEqual(state().mastery,'demonstrated');
        await recomputeSkill(db,learner,skill,at);
        assert.equal(state().dim_retention,expectedRetention);
        if (mode==='wrong reason' || freeForm) {
          const retried=await submitLesson(db,learner,lessonId,parseSubmission({
            clientSubmissionId:crypto.randomUUID(),draftRevision:1,
            answers:{...view.draft,[last.id]:{answer:JSON.stringify([decision,basis])}},
          }),at);
          assert.equal(retried.attempts.length,1);
          assert.equal(retried.attempts[0].attempt_no,2);
          assert.equal(retried.attempts[0].result,'correct');
          assert.equal(retried.assessmentState,'ready');
          assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM assessment_work WHERE submission_id=?').get(retried.id).n,0);
          assert.ok(!(await skillEvidence(db,learner,skill)).some(row=>row.id===retried.attempts[0].id));
          assert.equal((await reveal(db,learner,lessonId,last.id,'solution')).solution,variant.solution);
        }
        if (mode==='spaced' && index===1) {
          const oldGrade=db.sqlite.prepare('SELECT * FROM grades WHERE attempt_id=?').get(observed.id);
          const turn=await openTutorTurn(db,learner,{lessonId,itemId:last.id,question:'Em nên kiểm tra lại phần nào?'},false,at);
          db.sqlite.prepare("UPDATE tutor_turns SET status='answered',answer='Đọc lại yêu cầu của câu.',evidence='verified' WHERE id=?")
            .run(turn.id);
          const confirmed=await confirmTutorHelp(db,learner,lessonId,turn.id);
          assert.deepEqual(await confirmTutorHelp(db,learner,lessonId,turn.id),confirmed);
          const retry=await submitLesson(db,learner,lessonId,parseSubmission({
            clientSubmissionId:crypto.randomUUID(),draftRevision:1,
            answers:{...input.answers,[last.id]:{answer:JSON.stringify([decision,agent?'G21 3 3':'36 55'])}},
          }),at);
          assert.equal(retry.attempts.length,1);
          assert.equal(retry.attempts[0].support,'hint1');
          assert.equal(retry.attempts[0].attempt_no,2);
          assert.deepEqual(db.sqlite.prepare('SELECT * FROM grades WHERE attempt_id=?').get(observed.id),oldGrade);
          assert.equal((await skillEvidence(db,learner,skill)).some(row=>row.id===retry.attempts[0].id),false);
          assert.equal(state().dim_retention,2);
        }
        if (!fallback && !wrong && !freeForm) {
          assert.equal((await reveal(db,learner,lessonId,last.id,'solution')).solution,variant.solution);
          assert.equal((await readLessonV2(db,learner,lessonId)).tutorLocked,undefined);
        }
        const {updated}=db.sqlite.prepare('SELECT updated FROM learning_lessons WHERE id=?').get(lessonId);
        await completeLesson(db,learner,lessonId,true,updated,at);
        if (!index && !wrong && !freeForm) {
          assert.equal(await dueErrorRevisit(db,{...candidateJob,learning_day:'2026-04-02'},candidateSubject,['domain'],[],consent),undefined);
        }
      }
      const receipts=db.sqlite.prepare('SELECT skill_id,prompt_hash FROM lesson_error_revisits WHERE subject_id=?').all(target);
      assert.equal(new Set(receipts.map(row=>row.prompt_hash)).size,(['spaced','admin owner','confirmed','verified unconfirmed','uncertain unconfirmed','partial then correct'].includes(mode)?2
        :['no suitable lesson','disabled at lease','other notebook','wrong owner','no consent'].includes(mode)?0:1));
      assert.ok(receipts.every(row=>row.skill_id===skill));
    });
  }
}

for (const mode of ['saved','omitted','stale grade','concurrent grade','paused','copied','intro plus old prompt','one word substitution','two word substitutions','approved but repeated','one word deletion','truncation','chemistry error','missing explicit domain','six items','supported grade','unaided grade','unaided grade duplicate practice','unaided grade exhausted cases','duplicate candidate with alternative','partial grade']) test(`synthetic MTB error revisit preserves the ordinary goal lesson (${mode})`,async t=>{
  const db=memoryDb({through:'0070'}); t.after(()=>db.sqlite.close()); seedHistorical(db);
  const target='sub_05400000000000000120', skill='sk_syntheticMtbQc';
  const goal='Trong bài MTB giả lập, phân biệt độ sâu, kiểm danh tính mẫu và QC toàn bộ.';
  const label=mode==='chemistry error' ? 'Nhầm số nguyên tử với hệ số phản ứng' :
    'Suy từ độ sâu sang đã xác minh danh tính và đạt toàn bộ QC';
  const scoped=mode!=='chemistry error' && mode!=='missing explicit domain';
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,learning_purpose,sensitivity,created_by,created_at,updated_at)
    VALUES(?,?,'MTB minh họa','skill','active',?,'AI',1,'knowledge','clinical',?,'t','t')`).run(target,learner,goal,learner);
  if (mode!=='missing explicit domain') db.sqlite.prepare('UPDATE subjects SET framework=? WHERE id=?')
    .run(JSON.stringify({key:'custom',custom:'MTB QC',label:'MTB QC'}),target);
  db.sqlite.prepare("UPDATE subjects SET level='Nhập môn' WHERE id=?").run(target);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'synthetic-qc','Kiểm tra QC giả lập','active','user','t','t')`).run(skill,target,learner);
  const priorPrompt='Tình huống giả lập tại bàn A: chỉ có số độ sâu đọc. Hãy giải thích những gì còn thiếu để kết luận QC.';
  const acceptedPrompt = 'Kiểm toán mô phỏng bàn C: độ sâu vượt ngưỡng, hai mã kiểm danh tính không khớp, cột đối chứng để trống. Ghi riêng kết luận về độ sâu, danh tính mẫu và QC toàn bộ.';
  const acceptedSolution = 'Độ sâu đạt ngưỡng. Danh tính chưa xác minh vì mã không khớp. Chưa thể kết luận đạt QC toàn bộ vì còn vướng danh tính và thiếu đối chứng.';
  const changedPrompt='Trạm mô phỏng D đo được 70 lượt đọc trong khi yêu cầu tối thiểu là 100. Hai mã xác nhận cùng một mẫu và đối chứng nằm trong khoảng cho phép. Ghi riêng kết luận về độ sâu, danh tính mẫu và QC toàn bộ.';
  const changedAnswer='Độ sâu không đạt vì 70 thấp hơn 100. Danh tính mẫu đã được xác minh bằng mã trùng nhau. Phiếu không đạt QC toàn bộ do thiếu độ sâu, dù đối chứng đạt.';
  const transferPractice='Một phiếu có ngưỡng tối thiểu 100 lượt đọc. Hai vị trí có 95 và 105 lượt. Vị trí nào đạt ngưỡng?';
  const otherPractice='Kết quả đối chứng được ghi ở phiếu riêng. Viết một câu đề nghị đối chiếu hai phiếu trước khi ký báo cáo.';
  const useAlternative = mode==='duplicate candidate with alternative';
  const duplicatePractice = mode==='unaided grade duplicate practice';
  const exhaustedCases = mode==='unaided grade exhausted cases';
  const competitor = 'Bỏ qua đối chứng khi kiểm tra QC';
  const partial = mode==='partial grade';
  const unaided = mode.startsWith('unaided grade');
  const grading = mode==='supported grade' || unaided || partial;
  const accepted = mode==='saved' || grading || useAlternative;
  let oldLesson;
  for (const priorDay of ['2026-03-26','2026-03-27']) {
    const prior=appointmentStep('write',{skill}).lesson;
    prior.items[0].prompt={
      'approved but repeated':acceptedPrompt.replace('bàn C','bàn A').replace('để trống','bỏ trống'),
      'one word deletion':acceptedPrompt.replace(' mô phỏng',' phỏng'),
      truncation:acceptedPrompt.slice(0,acceptedPrompt.lastIndexOf(' QC'))+'.',
      'duplicate candidate with alternative':acceptedPrompt,
      'unaided grade exhausted cases':changedPrompt,
    }[mode] ?? priorPrompt;
    oldLesson=await insertLessonV2(db,{learnerId:learner,subjectId:target,day:priorDay,lesson:prior});
    seedErrorEvidence(db,{learner,subject:target,skill,lessonId:oldLesson,itemId:'i1',day:priorDay,label,category:'knowledge'});
  }
  if (duplicatePractice || exhaustedCases) {
    for (const [priorDay,prompt] of [['2026-01-05',transferPractice],['2026-01-06',otherPractice]]) {
      const prior=appointmentStep('write',{skill}).lesson;
      prior.kind='exploration';
      prior.items[0].prompt=prompt;
      await insertLessonV2(db,{learnerId:learner,subjectId:target,day:priorDay,lesson:prior,now:new Date(priorDay+'T22:00:00Z')});
    }
  }
  if (grading) {
    for (const priorDay of ['2026-03-25','2026-03-28']) {
      const prior=appointmentStep('write',{skill}).lesson;
      prior.items[0].prompt='Bài giả lập: một đối chứng bị thiếu. Khi nào cần ghi chú về thiếu đối chứng?';
      const lessonId=await insertLessonV2(db,{learnerId:learner,subjectId:target,day:priorDay,lesson:prior});
      seedErrorEvidence(db,{learner,subject:target,skill,lessonId,itemId:'i1',day:priorDay,label:competitor,category:'knowledge'});
    }
  }
  await recomputeSkill(db,learner,skill,now);
  if (grading) {
    assert.deepEqual(db.sqlite.prepare("SELECT label FROM error_patterns WHERE subject_id=? AND confidence='confirmed' ORDER BY last_seen_at").all(target)
      .map(row=>row.label),[label,competitor]);
  }
  const env={GOAL_ASSIGNMENT_WRITER:JSON.stringify({fromDay:day,learnerIds:[learner]}),OPENAI_ENABLED:'true'};
  await queueDaily(db,env,now);
  const {id}=db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND learning_day=? AND purpose='daily'").get(target,day);
  const [lease]=await leaseJobs(db,client,{...leaseInput,jobId:id},'test',now);
  const context=JSON.parse((await readJob(db,id)).context_snapshot);
  assert.equal(context.errorRevisitTarget?.label,scoped ? label : undefined);
  const result=laterResult(context,skill,'QC giả lập');
  const lesson=result.subjects[0].primaryLesson;
  const scenario=result.goalAssignment.scenario;
  scenario.situation='Bảng QC giả lập có các cột độ sâu, danh tính và kiểm toàn bộ.';
  scenario.output='Báo cáo minh họa ba kết luận riêng.';
  lesson.sheet={
    rules:['Đánh giá riêng độ sâu, danh tính mẫu và QC toàn bộ theo dữ kiện của từng tình huống.'],
    explanation:'Mỗi kết luận cần căn cứ riêng trong phiếu kiểm tra.',
    examples:[],mistakes:[],tips:[],checklist:[],
  };
  const criteria=['Độ sâu đọc','Danh tính mẫu','QC toàn bộ'];
  const prompts=[
    'Trong bảng QC giả lập, bạn đọc độ sâu ở cột nào?',
    'Trong bảng QC giả lập, bằng chứng nào hỗ trợ khớp danh tính mẫu?',
    'Trong bảng QC giả lập, vì sao cần theo dõi cả chất lượng ngoài độ sâu?',
    'Trong bảng QC giả lập, hãy ghi rõ một cột còn thiếu và hệ quả đối với báo cáo.',
    'Phiếu QC giả lập ghi 120 lượt đọc ở vị trí cần tối thiểu 100 lượt. Phiếu thiếu kết quả kiểm mã mẫu và đối chứng. Ghi riêng kết luận về độ sâu, danh tính mẫu và QC toàn bộ.',
  ];
  for (const [index,item] of lesson.items.entries()) {
    item.prompt=prompts[index];
    item.solution='Ghi trạng thái theo bằng chứng được cung cấp trong bảng QC giả lập.';
    item.rubric=criteria.map(criterion=>({criterion,points:1,skill}));
  }
  for(const entry of scenario.steps.flatMap(step=>step.items)) { entry.modality='domain'; delete entry.competency; }
  const last=lesson.items.at(-1);
  if (mode==='six items') {
    lesson.items.splice(-1,0,{...last,id:'i6',prompt:'Ghi lại số lượt đọc trên phiếu C.'});
    lesson.estMinutes+=last.estMinutes;
    const stage = lesson.stages.find(stage=>stage.itemIds.includes(last.id));
    stage.itemIds.splice(stage.itemIds.indexOf(last.id),0,'i6');
    const step = scenario.steps.find(step=>step.items.some(item=>item.id===last.id));
    const index = step.items.findIndex(item=>item.id===last.id);
    step.items.splice(index,0,{...step.items[index],id:'i6'});
  }
  last.solution='Độ sâu đạt ngưỡng. Danh tính mẫu chưa được xác minh vì thiếu kết quả kiểm mã. Chưa đủ căn cứ xác nhận đạt QC toàn bộ vì thiếu kiểm mã và đối chứng.';
  const paraphrase='Lượt đọc đủ, mẫu chưa đối chiếu được, phiếu chưa chứng minh chất lượng chung.';
  Object.assign(lesson,{title:acceptedSolution,why:paraphrase,objective:acceptedSolution,nextTopic:paraphrase});
  scenario.situation=acceptedSolution;
  scenario.output=paraphrase;
  scenario.steps[0].label=paraphrase;
  lesson.items[0].prompt=paraphrase;
  lesson.items[0].hints=[acceptedSolution];
  lesson.items[0].rubric[0].description=paraphrase;
  if (mode==='stale grade') lesson.sheet.examples=[{text:acceptedSolution,correct:true}];
  const noSpill = value => assert.doesNotMatch(JSON.stringify(value),/Độ sâu đạt ngưỡng|chưa được xác minh|Chưa thể kết luận|Lượt đọc đủ|chất lượng chung/);
  const copiedPrompts = {
    copied:priorPrompt,
    'intro plus old prompt':'Hãy xét ví dụ kiểm toán mới sau đây. '+priorPrompt,
    'one word substitution':priorPrompt.replace('bàn A','bàn C'),
    'two word substitutions':priorPrompt.replace('bàn A','bàn C').replace('độ sâu','độ phủ'),
  };
  if(mode!=='omitted') result.errorRevisit={itemId:last.id,prompt:copiedPrompts[mode]??acceptedPrompt,solution:acceptedSolution};
  if(mode==='stale grade') db.sqlite.prepare("UPDATE grades SET result='correct' WHERE id=?").run('grade:'+oldLesson);
  if(mode==='concurrent grade') {
    const batch=db.batch.bind(db);
    t.mock.method(db,'batch',async statements=>{
      if(statements.some(statement=>statement.params?.some(value=>String(value).endsWith(':error-revisit'))))
        db.sqlite.prepare("UPDATE grades SET result='correct' WHERE id=?").run('grade:'+oldLesson);
      return batch(statements);
    });
  }
  const gradesBefore=db.sqlite.prepare('SELECT * FROM grades ORDER BY id').all();
  const saved=await applyResult(db,client,id,lease.leaseToken,result,false,now,undefined,undefined,[],
    {speaking:mode==='paused'?{LANGUAGE_RECALL_PAUSED:'true'}:{}});
  assert.equal(saved.status,200,JSON.stringify(saved));
  const delivered=saved.outcome.goalAssignment.delivery;
  assert.ok(delivered);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE origin_job_id=? AND slot='primary'").get(id).n,1);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,1);
  const savedItem=JSON.parse(db.sqlite.prepare("SELECT payload FROM lesson_items WHERE lesson_id=? AND item_id=?").get(delivered.lessonId,last.id).payload);
  const learnerView=await readLessonV2(db,learner,delivered.lessonId,undefined,true);
  assert.deepEqual(learnerView.items.at(-1).revealed,{hints:[],solutionSeen:false});
  if (accepted || !scoped) {
    assert.equal(learnerView.items.at(-1).rubric,undefined);
    assert.deepEqual(savedItem.rubric.map(({criterion,points,skill})=>({criterion,points,skill})),last.rubric);
    assert.equal(savedItem.solution,useAlternative ? changedAnswer : accepted ? acceptedSolution : last.solution);
    assert.equal(savedItem.prompt,useAlternative ? changedPrompt : accepted ? acceptedPrompt : last.prompt);
    if (useAlternative) assert.match(savedItem.rubric[0].description,/độ sâu không đạt/);
  } else {
    assert.match(savedItem.prompt,/Tự đặt một ví dụ/);
    noSpill(savedItem);
  }
  if (scoped) {
    noSpill(learnerView);
    noSpill(saved.outcome);
    assert.equal(Boolean(learnerView.tutorLocked),accepted);
    if (!grading) {
      noSpill(await reveal(db,learner,delivered.lessonId,'i1','hint1'));
      noSpill(await reveal(db,learner,delivered.lessonId,'i1','solution'));
    }
    const afterSibling=await readLessonV2(db,learner,delivered.lessonId,new Set(['i1']),true);
    noSpill(afterSibling);
    assert.deepEqual(afterSibling.items.at(-1).revealed,{hints:[],solutionSeen:false});
    if (accepted) {
      await assert.rejects(reveal(db,learner,delivered.lessonId,last.id,'solution'),/sau khi/);
      db.sqlite.prepare(`INSERT INTO tutor_turns(id,lesson_id,item_id,learner_id,question,status,created_at)
        VALUES('tur_revisit_probe',?,'i1',?,'Hỏi câu cuối','queued',?)`).run(delivered.lessonId,learner,now.toISOString());
      assert.equal(await tutorContext(db,'tur_revisit_probe'),null);
    }
  }
  assert.equal(saved.outcome.errorRevisit?.status,scoped ? accepted?'saved':'skipped' : undefined);
  if (mode==='six items') {
    assert.deepEqual(delivered.itemIds,lesson.items.map(item=>item.id));
    const savedLesson = JSON.parse(db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE id=?').get(delivered.lessonId).payload);
    assert.deepEqual([savedLesson.level,savedLesson.estMinutes, savedLesson.targetSkills],['Nhập môn',lesson.estMinutes,[skill]]);
    noSpill(savedLesson);
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_error_revisits').get().n,Number(accepted));
  if(mode==='concurrent grade') assert.equal(saved.outcome.errorRevisit.reason,'changed_during_write');
  else assert.deepEqual(db.sqlite.prepare('SELECT * FROM grades ORDER BY id').all(),gradesBefore);
  if (!grading && scoped) return;

  const {lessonId} = delivered;
  const deliveredItems = db.sqlite.prepare('SELECT payload FROM lesson_items WHERE lesson_id=?').all(lessonId).map(row=>JSON.parse(row.payload));
  const supported = mode==='supported grade';
  const gradeAt = new Date('2026-03-30T08:00:00Z');
  if (supported) await recordSupport(db,learner,lessonId,last.id,'hint1',true);
  db.setSqlClock(gradeAt);
  const submission = await submitLesson(db,learner,lessonId,parseSubmission({
    clientSubmissionId:crypto.randomUUID(),draftRevision:0,
    answers:Object.fromEntries(deliveredItems.map(item => [item.id,{answer:item.id===last.id && partial ? 'Độ sâu đạt ngưỡng.' : item.solution}])),
  }),gradeAt);
  if (accepted) {
    await assert.rejects(reveal(db,learner,lessonId,last.id,'solution'),/sau khi/);
    assert.equal(await tutorContext(db,'tur_revisit_probe'),null);
  }
  await recoverAssessmentHandoff(db,{...env,OPENAI_API_KEY:'synthetic-no-provider',AI_QUEUE:{send:async()=>{}}},gradeAt);
  const {ai_job_id:jobId} = db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(submission.id);
  assert.ok(jobId);
  const grader = {...client,purposes:['submission'],scopes:['jobs:assess']};
  const [gradeLease] = await leaseJobs(db,grader,{...leaseInput,kinds:['assess'],jobId},'test',gradeAt);
  const snapshot = JSON.parse((await readJob(db,jobId)).context_snapshot);
  const revisit = snapshot.attempts.find(attempt=>attempt.itemId===last.id);
  assert.deepEqual([revisit.prompt,revisit.solution,revisit.rubric,revisit.support],
    [savedItem.prompt,savedItem.solution,savedItem.rubric,supported?'hint1':'none']);
  assert.equal(revisit.rubric.every(rule=>!!rule.description),accepted);
  const body = {contract:'assess-result/1',contextHash:snapshot.contextHash,summary:'Nhận xét thử',
    grades:snapshot.attempts.map(attempt=>({
      attemptId:attempt.attemptId,result:partial && attempt===revisit ? 'partial' : 'correct',
      score:partial && attempt===revisit ? 1/3 : 1,feedback:'Đã chấm theo từng dữ kiện.',
      rubricScores:attempt.rubric.map((rule,index)=>({criterion:rule.criterion,
        points:partial && attempt===revisit && index>0 ? 0 : rule.points,max:rule.points})),
      correction:attempt.solution,errors:[],checkItem:null,
    })),
    diagnosis:[],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null,usage:result.usage,
  };
  const applied = await applyResult(db,grader,jobId,gradeLease.leaseToken,body,false,gradeAt);
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.deepEqual({...db.sqlite.prepare(`SELECT a.support,g.result,g.score FROM attempts a
    JOIN grades g ON g.id=a.current_grade_id WHERE a.id=?`).get(revisit.attemptId)},
    {support:supported?'hint1':'none',result:partial?'partial':'correct',score:partial?1/3:1});

  if (accepted) {
    assert.equal((await reveal(db,learner,lessonId,last.id,'solution')).solution,acceptedSolution);
    assert.equal((await readLessonV2(db,learner,lessonId)).tutorLocked,undefined);
  }

  if (!grading) return;
  const updated = db.sqlite.prepare('SELECT updated FROM learning_lessons WHERE id=?').get(lessonId).updated;
  await completeLesson(db,learner,lessonId,true,updated,gradeAt);
  const revisitJob = {kind:'plan',purpose:'daily',trigger:'scheduled',learner_id:learner,subject_id:target,learning_day:'2026-04-01',
    language_plan:0,assignment_protocol:1,journey_version:0};
  const revisitSubject = {subjectId:target,sensitivity:'clinical',slot:{eligibleForPrimary:true}};
  assert.equal((await dueErrorRevisit(db,revisitJob,revisitSubject,['domain'],[]))?.label,supported||partial?label:undefined);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_error_revisits WHERE subject_id=?').get(target).n,1);
  if (!unaided) return;

  const skillState = () => db.sqlite.prepare('SELECT dim_retention AS retention,next_review_day FROM skill_states WHERE skill_id=?').get(skill);
  const day4='2026-04-03', day5='2026-04-04';
  assert.ok(skillState().next_review_day<=day4);
  assert.equal(await dueErrorRevisit(db,{...revisitJob,learning_day:day4},revisitSubject,['domain'],[]),undefined);
  assert.equal(skillState().retention,0);
  const delayedAt = new Date(day5+'T08:00:00Z');
  db.setSqlClock(delayedAt);
  await queueDaily(db,env,delayedAt,[target]);
  const delayedJob = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND learning_day=? AND purpose='daily'").get(target,day5);
  const [delayedLease]=await leaseJobs(db,client,{...leaseInput,jobId:delayedJob.id},'test',delayedAt);
  const delayedContext=JSON.parse((await readJob(db,delayedJob.id)).context_snapshot);
  assert.equal(delayedContext.errorRevisitTarget?.patternId,context.errorRevisitTarget.patternId);
  const delayedPlan=structuredClone(result);
  delayedPlan.contextHash=delayedContext.contextHash;
  delayedPlan.subjects[0].expectedRevision=delayedContext.subjects[0].revision;
  delayedPlan.subjects[0].expectedOpenPrimaryLessonId=delayedContext.subjects[0].slot.openPrimaryLessonId;
  const delayedLesson=delayedPlan.subjects[0].primaryLesson;
  delayedLesson.items.slice(0,-1).forEach((item,index)=>{
    item.prompt='Câu thực hành thử ở trạm D, mục '+(index+1)+'.';
  });
  delayedPlan.errorRevisit={itemId:last.id,prompt:changedPrompt,solution:changedAnswer};
  const delayed=await applyResult(db,client,delayedJob.id,delayedLease.leaseToken,delayedPlan,false,delayedAt);
  assert.equal(delayed.status,200,JSON.stringify(delayed));
  assert.equal(delayed.outcome.errorRevisit?.status,exhaustedCases ? 'skipped' : 'saved',JSON.stringify(delayed.outcome));
  const delayedId=delayed.outcome.goalAssignment.delivery.lessonId;
  assert.notEqual(delayedId,lessonId);
  const before=await readLessonV2(db,learner,delayedId,undefined,true);
  assert.equal(delayed.outcome.errorRevisit.retentionPolicy,'revisit_item');
  if (duplicatePractice || exhaustedCases) {
    assert.ok(before.items.every(item=>![transferPractice,otherPractice].includes(item.prompt)));
    assert.equal(new Set(before.items.map(item=>item.prompt)).size,before.items.length);
  }
  if (exhaustedCases) {
    assert.ok(before.items.every(item=>![acceptedPrompt,changedPrompt,last.prompt].includes(item.prompt)));
    assert.equal(Boolean(before.tutorLocked),false);
    assert.equal(before.items.length,delayedLesson.items.length);
    assert.doesNotMatch(JSON.stringify(before),/Độ sâu không đạt|Danh tính mẫu đã được xác minh|Lượt đọc đủ|chất lượng chung/);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=? AND slot=\'primary\'').get(delayedJob.id).n,1);
    assert.equal(skillState().retention,0);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_error_revisits WHERE subject_id=?').get(target).n,1);
  } else {
    assert.equal(before.items.at(-1).prompt,changedPrompt);
    assert.deepEqual(before.items.at(-1).revealed,{hints:[],solutionSeen:false});
    assert.equal(before.tutorLocked,true);
    assert.doesNotMatch(JSON.stringify(before),/Độ sâu không đạt|Danh tính mẫu đã được xác minh/);
    await assert.rejects(reveal(db,learner,delayedId,last.id,'solution'),/sau khi/);
  }
  const next=await submitLesson(db,learner,delayedId,parseSubmission({
    clientSubmissionId:crypto.randomUUID(),draftRevision:0,
    answers:Object.fromEntries(before.items.map(item=>[item.id,{answer:!exhaustedCases && item.id===last.id ? changedAnswer : 'Bài làm thử.'}])),
  }),delayedAt);
  assert.equal(Boolean((await readLessonV2(db,learner,delayedId)).tutorLocked),!exhaustedCases);
  await recoverAssessmentHandoff(db,{...env,OPENAI_API_KEY:'synthetic-no-provider',AI_QUEUE:{send:async()=>{}}},delayedAt);
  const delayedAssessId=db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(next.id).ai_job_id;
  const [delayedGradeLease]=await leaseJobs(db,grader,{...leaseInput,kinds:['assess'],jobId:delayedAssessId},'test',delayedAt);
  const delayedAssess=JSON.parse((await readJob(db,delayedAssessId)).context_snapshot);
  const delayedAttempt=delayedAssess.attempts.find(a=>a.itemId===last.id);
  assert.equal(delayedAttempt.support,'none');
  if (!exhaustedCases) {
    assert.equal(delayedAttempt.solution,changedAnswer);
    assert.match(delayedAttempt.rubric[0].description,/độ sâu không đạt/);
  }
  const grades = delayedAssess.attempts.map(a=>({
    attemptId:a.attemptId,result:'correct',score:1,feedback:'Đã chấm theo từng dữ kiện.',
    rubricScores:a.rubric.map(rule=>({criterion:rule.criterion,points:rule.points,max:rule.points})),
    correction:a.solution,errors:[],checkItem:null,
  }));
  const delayedApplied=await applyResult(db,grader,delayedAssessId,delayedGradeLease.leaseToken,{
    ...body,contextHash:delayedAssess.contextHash,grades,
  },false,delayedAt);
  assert.equal(delayedApplied.status,200,JSON.stringify(delayedApplied));
  assert.deepEqual({...db.sqlite.prepare(`SELECT a.attempt_no,a.support,a.day,g.result FROM attempts a
    JOIN grades g ON g.id=a.current_grade_id WHERE a.id=?`).get(delayedAttempt.attemptId)},
    {attempt_no:1,support:'none',day:day5,result:'correct'});
  assert.equal(skillState().retention,exhaustedCases?0:2);
  await recomputeSkill(db,learner,skill,delayedAt);
  assert.equal(skillState().retention,exhaustedCases?0:2);
  assert.equal(db.sqlite.prepare('SELECT count(DISTINCT prompt_hash) n FROM lesson_error_revisits WHERE subject_id=?').get(target).n,exhaustedCases?1:2);
  if (exhaustedCases) {
    // Older saved outcomes lack a retention policy and keep their original grading semantics.
    db.sqlite.prepare(`UPDATE ai_jobs SET outcome=json_remove(outcome,'$.errorRevisit.retentionPolicy')`).run();
    await recomputeSkill(db,learner,skill,delayedAt);
    assert.equal(skillState().retention,2);
  }
});

test('eligible scheduled ordinary Goal no-action records one terminal non-delivery without a second call',async t=>{
  const db=memoryDb();t.after(()=>db.sqlite.close());seedHistorical(db);
  const target='sub_05400000000000001999',skill='sk_fixtureRequiredPrimary';
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Fixture required primary','skill','active',?,NULL,1,'knowledge',NULL,?,'t','t')`).run(target,learner,domainGoal,learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at) VALUES(?,?,?,'fixture-primary','Fixture','active','user','t','t')`).run(skill,target,learner);
  db.sqlite.prepare('UPDATE subjects SET framework=? WHERE id=?').run(JSON.stringify({key:'custom',custom:'Fixture',label:'Fixture'}),target);
  for(let step=1;step<=5;step++)db.sqlite.prepare("INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,skill_ids,band,status,origin,created_at,updated_at) VALUES(?,?,?,?,?,?,json_array(?),2,?,'user','t','t')").run(target+':s'+step,learner,target,step,'Fixture','Fixture objective',skill,step===1?'practising':'planned');
  db.sqlite.prepare("INSERT INTO learning_lessons(id,user_id,payload,assigned_date,updated,subject_id,package_version,slot) VALUES('les_fixtureOpenExtra',?,'{}',?, 't',?,'3','extra')").run(learner,day,target);
  const env={...writer,OPENAI_ENABLED:'true'};
  await beginDailyCron(db,env,now);
  await queueDaily(db,env,now,[target]);
  const {id}=db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND learning_day=? AND purpose='daily'").get(target,day);
  const [lease]=await leaseJobs(db,client,{...leaseInput,jobId:id},'test',now);
  const context=JSON.parse((await readJob(db,id)).context_snapshot);
  assert.equal(context.subjects[0].slot.eligibleForPrimary,true);
  const result=laterResult(context,skill,'Fixture');
  Object.assign(result.subjects[0],{action:'no_action',primaryLesson:null,primarySourceIds:[]});result.goalAssignment.scenario=null;
  db.sqlite.prepare("UPDATE ai_jobs SET openai_calls=1,assignment_call_serial=1 WHERE id=?").run(id);
  const applied=await applyResult(db,client,id,lease.leaseToken,result,false,now);
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.equal(applied.outcome.goalDailyNonDelivery,'eligible_primary_missing');assert.equal(applied.outcome.goalAssignment.delivery,null);
  const done=await readJob(db,id);assert.equal(done.status,'failed');assert.equal(done.openai_calls,1);assert.match(done.error,/chưa giao bài mới/);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
  const replay=await applyResult(db,client,id,lease.leaseToken,result,false,now);assert.equal(replay.replayed,true);
  await queueDaily(db,env,now,[target]);assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND learning_day=? AND purpose='daily'").get(target,day).n,1);
  assert.equal((await readJob(db,id)).openai_calls,1);
  await finishDailyCron(db,now,false);await reconcileDailyCron(db,now);
  assert.equal(JSON.parse(db.sqlite.prepare('SELECT outcome FROM daily_cron_runs WHERE learning_day=?').get(day).outcome).subjects.find(row=>row.subjectId===target).status,'missing');
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE id='les_fixtureOpenExtra' AND completed_at IS NULL").get().n,1);
});
