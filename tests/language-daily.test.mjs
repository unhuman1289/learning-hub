import { measuredListeningAuthoring } from '../lib/audio/listening-authoring.ts';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { enginePackage } from './fixtures/lesson-engine.mjs';
import { reveal } from '../lib/lesson-v2/actions.ts';
import { openTutorTurn } from '../lib/tutor/service.ts';
import { tutorContext } from '../lib/tutor/context.ts';
import { seedErrorEvidence, appointmentError } from './fixtures/error-revisit.mjs';
import { recomputeSkill } from '../lib/learner-model/recompute.ts';
import { dueErrorRevisit } from '../lib/ai-jobs/error-revisit.ts';
import { languageJourneyCapability } from '../lib/contracts/language-plan.ts';
import { grantVerifiedPlannerSpeaking, verifiedSpeakingPlanner } from './speaking-owner-consent-fixture.mjs';
import { solReceipt } from './fixtures/sol-receipt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { memoryDb } from './d1-adapter.mjs';
import { seedListeningRequest } from './listening-authoring-fixture.mjs';
import { enqueue, queueDaily, queuePreparedDaily, recoverFailedPreparedDaily } from '../lib/ai-jobs/queue.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { applyPreparedDaily, applyResult } from '../lib/ai-jobs/result.ts';
import { insertLessonV2, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { submitLesson } from '../lib/evidence/submit.ts';
import { beginDailyCron, finishDailyCron, reconcileDailyCron } from '../lib/ai-jobs/daily-journal.ts';
import { collectAlerts, sendPendingNightlyAlertDigest } from '../lib/alerts.ts';
import { requestLanguagePlan, readRequestedLanguagePlan } from '../lib/ai-jobs/request-language-plan.ts';
import { requestDailyNotebookPlan } from '../lib/ai-jobs/request-daily-plan.ts';
import { createManualPlan, readManualPlan } from '../lib/ai-jobs/manual-plan.ts';
import { assertDailyContext, DailyContextChanged, finishStaleDailyLease } from '../lib/ai-jobs/daily-context.ts';
import { todayFor } from '../lib/today.ts';
import { readSpeakingAssignment } from '../lib/lesson-v2/language-assignments.ts';
import { processJob } from '../lib/ai/job.mjs';
import { audioVariant } from '../lib/audio/hash.mjs';
import { pcmWavDurationMs } from '../lib/audio/wav.ts';
import { openAiLanguageVoices, openAiRealtimeLanguageVoices } from '../lib/audio/openai-voices.ts';
import { consumeOpenAi } from '../build/openai-queue.ts';
import { createBackup } from '../lib/backup-store.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';
import { stage, upsertSource } from '../lib/knowledge/service.ts';
import { appointmentStep, journeyResult, scenario } from './fixtures/language-journey.mjs';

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
  kinds:['plan'],max:1,capabilities:['lesson-v3','adaptive-plan','language-plan-v1','language-scenario-v1'],
  runner:{name:'synthetic',version:'1',model:'none'},
};

function lessonPackage(entry) {
  const lesson = structuredClone(entry);
  return {...lesson,contract:'lesson-package/3',knowledge:[],kind:'new',targetSkills:[skill],reasonRefs:[skill],
    items:lesson.items.map(item=>({...item,skills:[skill],...(item.rubric && {
      rubric:item.rubric.map(criterion=>({...criterion,skill})),
    })}))};
}

const readySpeaking=verifiedSpeakingPlanner;

function setup(t, locale = 'de-DE', through = '0054') {
  const db = memoryDb({through});
  t.after(()=>db.sqlite.close());
  db.sqlite.exec(`CREATE TRIGGER fixture_baseline_language_queue AFTER INSERT ON ai_jobs
    WHEN NEW.journey_version=1 BEGIN UPDATE ai_jobs SET journey_version=0 WHERE id=NEW.id; END;`);
  db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner','demo@example.test','learner','active',1)").run(learner);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(learner);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ ngôn ngữ thử','skill','active','language',?,?,'t','t')`).run(subject,learner,locale,learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'synthetic-language','Kỹ năng thử','active','user','t','t')`).run(skill,subject,learner);
  db.sqlite.exec(`INSERT INTO knowledge_versions(seq,id,status,created_by,reason,created_at)
    VALUES(1,'synthetic-version','active','fixture','Ghi chú thư viện thử','2026-03-20T08:00:00Z');
    INSERT INTO knowledge_sources(id,url,title,publisher,source_type,read_scope,retrieved_at,language,added_seq,created_by)
    VALUES('library-source','https://synthetic.example.test/library','Thông báo thử','Thư viện thử','official_doc','partial','2026-03-20T08:00:00Z','de',1,'fixture');
    INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq)
    VALUES('library-note','library-source','Giờ mở cửa','Thư viện minh họa mở cửa lúc mười giờ.',1);
    INSERT INTO knowledge_terms(note_id,term,weight) VALUES('library-note','ngon',4);`);
  db.sqlite.prepare("INSERT INTO knowledge_links(note_id,subject_id,added_seq) VALUES('library-note',?,1)").run(subject);
  grantVerifiedPlannerSpeaking(db,learner);
  return db;
}

async function start(db, capability = request, speakingBindings = readySpeaking) {
  await queueDaily(db,{},now);
  const job = db.sqlite.prepare('SELECT * FROM ai_jobs WHERE learning_day=? AND subject_id=?').get(day,subject);
  const [lease] = await leaseJobs(db,client,capability,'test',now,speakingBindings);
  assert.equal(lease?.jobId,job?.id);
  const current = await readJob(db,job.id);
  return {job,lease,context:JSON.parse(current.context_snapshot)};
}

function result(context, assignments) {
  return {
    contract:'plan-result/1',contextHash:context.contextHash,summary:'Kế hoạch thử',subjects:[],explorations:[],
    languagePlan:{protocol:1,subjectId:context.subjects[0].subjectId,expectedRevision:context.subjects[0].revision,assignments,reason:'Hẹn kỹ năng còn lại dịp sau.'},
    usage:{model:'none',inputTokens:0,outputTokens:0,ms:0},
  };
}

const reading = () => ({type:'reader',skill:'read',sourceIds:['library-source'],lesson:{...lessonPackage(scientificNote),sources:[]}});
const speaking = () => ({type:'call',skill:'speak',scenario:{
  locale:'de-DE',title:'Đổi giờ hẹn',situation:'Cuộc hẹn thử với thư viện',learnerRole:'Người đặt hẹn',partnerRole:'Nhân viên thư viện',
  goal:'Nêu yêu cầu và xác nhận giờ hẹn',criteria:['Nêu nhu cầu đổi giờ','Xác nhận khung giờ mới'],maxSeconds:300,
}});
const listening = () => ({type:'reader',skill:'listen',lesson:{...lessonPackage(listeningLesson),sheet:structuredClone(germanLesson.sheet)}});

for (const [label, speakingBindings] of [
  ['room absent',{...readySpeaking,SPEAKING_ROOM:undefined}],
  ['privacy withdrawn',{...readySpeaking,SPEAKING_OWNER_RETENTION:'different-retention'}],
]) {
  test(`automation lease requires server call readiness and still saves Read (${label})`,async t=>{
    const db=setup(t);
    const {job,lease,context}=await start(db,request,speakingBindings);
    assert.equal(context.languagePlan.speakingLocale,null);
    assert.equal(context.languagePlan.lanes.find(lane=>lane.skill==='speak').reason,'call_unavailable');
    const saved=await applyResult(db,client,job.id,lease.leaseToken,result(context,[reading()]),false,now);
    assert.equal(saved.status,200);
    assert.deepEqual(db.sqlite.prepare('SELECT skill FROM language_assignments').all().map(row=>row.skill),['read']);
  });
}

for (const prepared of [false,true]) {
  test(`withdrawn Speak readiness preserves valid readers at ${prepared ? 'prepared' : 'immediate'} apply`,async t=>{
    const db=setup(t);
    const previous=await insertLessonV2(db,{learnerId:learner,subjectId:subject,day:yesterday,lesson:lessonPackage(germanLesson)});
    db.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-03-28T15:00:00Z' WHERE id=?").run(previous);
    const old=db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(previous);
    const withdrawn={...readySpeaking,SPEAKING_OWNER_RETENTION:'different-retention'};
    let job,lease,context;
    if (prepared) {
      const before=new Date('2026-03-28T17:00:00Z');
      db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
        VALUES('prior-submit',?,?,'whole-lesson','prior-submit','hash','graded','2026-03-28T15:00:00Z')`).run(learner,previous);
      job=await queuePreparedDaily(db,{},learner,previous,before);
      [lease]=await leaseJobs(db,client,request,'test',before,readySpeaking);
      context=JSON.parse((await readJob(db,job.id)).context_snapshot);
      const draft=await applyResult(db,client,job.id,lease.leaseToken,result(context,[reading(),speaking()]),false,before,undefined,undefined,[],{speaking:readySpeaking});
      assert.deepEqual(draft.outcome,{prepared:true});
      assert.deepEqual(await applyPreparedDaily(db,now,undefined,undefined,[],withdrawn),{failed:0});
    } else ({job,lease,context}=await start(db));
    assert.equal(context.languagePlan.lanes.find(lane=>lane.skill==='speak').available,true);
    const body=result(context,[reading(),speaking()]);
    if (!prepared) {
      const saved=await applyResult(db,client,job.id,lease.leaseToken,body,false,now,undefined,undefined,[],{speaking:withdrawn});
      assert.equal(saved.status,200);
    }
    const saved=await readJob(db,job.id);
    assert.equal(saved.status,'succeeded');
    const outcome=JSON.parse(saved.outcome);
    const {lanes}=outcome.languagePlan;
    assert.deepEqual(lanes.find(lane=>lane.skill==='speak'),{skill:'speak',status:'ineligible',reason:'call_unavailable',assignmentId:null,readerLessonId:null});
    assert.deepEqual(db.sqlite.prepare('SELECT skill FROM language_assignments').all().map(row=>row.skill),['read']);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans').get().n,0);
    assert.deepEqual(db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(previous),old);
    assert.deepEqual(await applyResult(db,client,job.id,lease.leaseToken,body,false,now,undefined,undefined,[],{speaking:readySpeaking}),
      {status:200,outcome,replayed:true});
    await queueDaily(db,{},now);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE learning_day=? AND subject_id=?').get(day,subject).n,1);
  });
}

test('ordinary Xin bài shares the automatic guard and day identity, including a snoozed primary', async t => {
  const db = setup(t);
  db.sqlite.prepare("UPDATE subjects SET learning_purpose='knowledge',target_language=NULL WHERE id=?").run(subject);
  const previous = await insertLessonV2(db, { learnerId: learner, subjectId: subject, day: yesterday, lesson: lessonPackage(germanLesson) });
  db.sqlite.prepare("UPDATE learning_lessons SET snoozed_until=? WHERE id=?").run('2026-03-30',previous);
  const bindings = { OPENAI_ENABLED:'true' };
  db.sqlite.prepare("UPDATE subjects SET legacy_track='AI',ai_enabled=1 WHERE id=?").run(subject);
  await assert.rejects(requestDailyNotebookPlan(db,bindings,learner,subject,now),error=>error.status===404);
  db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL WHERE id=?').run(subject);
  await assert.rejects(requestDailyNotebookPlan(db,bindings,'someone-else',subject,now),error=>error.status===404);
  await assert.rejects(requestDailyNotebookPlan(db,bindings,learner,subject,now),error=>error.status===409);
  assert.equal((await queueDaily(db,bindings,now)).subjects,0);
  const stamp = '2026-03-28T15:00:00Z';
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-sub',?,?,'whole-lesson','prior','h','graded',?)`).run(learner,previous,stamp);
  const [manual, repeated] = await Promise.all([
    requestDailyNotebookPlan(db,bindings,learner,subject,now),
    requestDailyNotebookPlan(db,bindings,learner,subject,new Date(now.getTime()+1)),
    queueDaily(db,bindings,now),
  ]);
  assert.deepEqual(repeated,manual);
  assert.deepEqual(await requestDailyNotebookPlan(db,bindings,learner,subject,now),manual);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM ai_jobs WHERE purpose='daily' AND subject_id=?").get(subject).n,1);
  assert.equal(db.sqlite.prepare("SELECT snoozed_until FROM learning_lessons WHERE id=?").get(previous).snoozed_until,'2026-03-30');
});

async function seedRecallEvidence(db,priorDay) {
  const previous = await insertLessonV2(db, { learnerId: learner, subjectId: subject, day: priorDay, lesson: lessonPackage(germanLesson) });
  const stamp = priorDay + 'T15:00:00Z';
  db.sqlite.prepare("UPDATE learning_lessons SET language_skill='listen',completed_at=? WHERE id=?").run(stamp, previous);
  db.sqlite.prepare("UPDATE lesson_items SET stage='independent' WHERE lesson_id=? AND item_id='i1'").run(previous);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-sub',?,?,'whole-lesson','prior','h','graded',?)`).run(learner, previous, stamp);
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at,stimulus)
    VALUES('prior-try','prior-sub',?,?,'i1',?,json_array(?),'recall',1,'x','none','lesson','graded','prior-grade',?,?,'audio')`)
    .run(learner, previous, subject, skill, priorDay, stamp);
  db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
    VALUES('prior-grade','prior-try','auto','correct',1,'saved',?)`).run(stamp);
  db.sqlite.prepare(`INSERT INTO skill_states(skill_id,learner_id,subject_id,mastery,mastery_ceiling,dim_knowledge,dim_recognition,
    dim_application,dim_retention,attempts_total,evidence_hash,recompute_token,updated_at,next_review_day)
    VALUES(?,?,?,'demonstrated','demonstrated',3,3,3,3,1,'h','x',?,?)`).run(skill, learner, subject, stamp, day);
  return previous;
}

function listeningWithRecall() {
  const entry = listening();
  const items = entry.lesson.items;
  items.push(items.shift());
  const recall = items.at(-1);
  entry.lesson.stages[0].itemIds = ['i2'];
  entry.lesson.stages.unshift({stage:'sheet',itemIds:[]});
  entry.lesson.stages.find(stage=>stage.stage==='independent').itemIds.push(recall.id);
  Object.assign(recall,{activity:'recall',attachment:'none',hints:[],estMinutes:2});
  for (const item of items.slice(0,-1)) item.estMinutes = 3;
  entry.lesson.estMinutes = items.reduce((total,item)=>total+item.estMinutes,0);
  entry.recallItemId = recall.id;
  return {entry,items,recall};
}

test('a language reader can add one short verified due recall, preserving the original grade', async t => {
  const prompt = readFileSync(new URL('../integrations/runner-prompts/plan-request.md',import.meta.url),'utf8');
  assert.match(prompt,/recallTarget.*independent.*Bỏ qua `recallItemId` khi thiếu đích ôn/);
  const db = setup(t);
  const priorDay = '2026-03-26';
  await seedRecallEvidence(db,priorDay);
  const grade = () => db.sqlite.prepare("SELECT * FROM grades WHERE id='prior-grade'").get();
  const original = grade();
  const {job,lease,context} = await start(db,{...request,capabilities:[...request.capabilities,'tts'],ttsVoices:openAiLanguageVoices});
  assert.deepEqual(context.languagePlan.recallTarget,{lane:'listen',skillId:skill});
  const read = reading();
  read.recallItemId = read.lesson.items.at(-1).id;
  assert.ok((await applyResult(db,client,job.id,lease.leaseToken,result(context,[read]),true,now)).errors
    .some(error=>error.code==='language_recall'));
  const {entry,items,recall}=listeningWithRecall();
  await seedCachedVoices(db,job,context,entry);
  const bucket = {head:async()=>({size:512})};
  const apply = dry => applyResult(db,client,job.id,lease.leaseToken,result(context,[entry]),dry,now,undefined,bucket);
  recall.hints = ['Gợi ý'];
  const hinted = await apply(true);
  assert.ok(hinted.errors.some(error=>error.code==='language_recall'),JSON.stringify(hinted));
  recall.hints = [];
  items.unshift(items.pop());
  assert.ok((await apply(true)).errors.some(error=>error.code==='language_recall'));
  items.push(items.shift());
  db.sqlite.prepare('UPDATE skill_states SET next_review_day=? WHERE skill_id=?').run('2026-04-04',skill);
  await assert.rejects(apply(true),DailyContextChanged);
  db.sqlite.prepare('UPDATE skill_states SET next_review_day=? WHERE skill_id=?').run(day,skill);
  const saved = await apply(false);
  assert.equal(saved.status,200,JSON.stringify(saved));
  const stored = db.sqlite.prepare("SELECT id,reason FROM learning_lessons WHERE origin_job_id=?").get(job.id);
  assert.match(stored.reason,/tự ôn kỹ năng đến hạn/);
  assert.equal(db.sqlite.prepare("SELECT stage FROM lesson_items WHERE lesson_id=? AND item_id=?").get(stored.id,recall.id).stage,'independent');
  db.sqlite.prepare("UPDATE learning_lessons SET listen_log=? WHERE id=?").run(JSON.stringify({[recall.id]:1}),stored.id);
  const submission = await submitLesson(db,learner,stored.id,{
    clientSubmissionId:'answer-due-recall',draftRevision:0,answers:{[recall.id]:{answer:'b'}},
  },now);
  assert.equal(submission.attempts[0].result,'correct');
  assert.equal(submission.attempts[0].support,'none');
  assert.ok(db.sqlite.prepare('SELECT next_review_day FROM skill_states WHERE skill_id=?').get(skill).next_review_day > day);
  assert.deepEqual(grade(),original);
});
test('rollback pauses new recall leases and drains saved preparations on a fresh restore',async t=>{
  const db=setup(t);
  const runbook=readFileSync(new URL('../docs/hub2/AI-API.md',import.meta.url),'utf8');
  const drainCheck=runbook.match(/```sql\n(SELECT j\.id, j\.status, j\.learning_day FROM ai_jobs j[\s\S]*?)\n```/)?.[1];
  assert.ok(drainCheck);
  const blockedIds=source=>source.sqlite.prepare(drainCheck).all().map(row=>row.id);
  const previous=await seedRecallEvidence(db,yesterday);
  db.sqlite.prepare("UPDATE learning_lessons SET draft=?,draft_revision=2 WHERE id=?")
    .run(JSON.stringify({i1:{answer:'Bản nháp giữ nguyên'}}),previous);
  const before = new Date('2026-03-28T17:00:00Z');
  const capabilities={...request,capabilities:[...request.capabilities,'tts'],ttsVoices:openAiLanguageVoices};
  const restore=async (source,at)=>{
    const snapshot=await createBackup(source,learner,at,'synthetic-rollback');
    const fresh=memoryDb({through:'0054'});
    t.after(()=>fresh.sqlite.close());
    // Account identities live outside the learning-data backup.
    fresh.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner','demo@example.test','learner','active',1)").run(learner);
    fresh.sqlite.exec(buildRestoreSql(snapshot));
    assert.equal(fresh.sqlite.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    return fresh;
  };
  const clean=await restore(db,before);
  const job=await queuePreparedDaily(db,{},learner,previous,before);
  assert.ok(job?.id);
  const [lease]=await leaseJobs(db,client,capabilities,'test',before);
  const context=JSON.parse((await readJob(db,job.id)).context_snapshot);
  assert.deepEqual(context.languagePlan.recallTarget,{lane:'listen',skillId:skill});
  const {entry}=listeningWithRecall();
  await seedCachedVoices(db,job,context,entry);
  const bucket={head:async()=>({size:512})};
  const body=result(context,[entry]);
  const ready=await applyResult(db,client,job.id,lease.leaseToken,body,false,before,undefined,bucket);
  assert.deepEqual(ready.outcome,{prepared:true});
  const draining=await restore(db,before);
  assert.equal((await readJob(draining,job.id)).prepared_result_hash,(await readJob(db,job.id)).prepared_result_hash);
  assert.deepEqual(blockedIds(draining),[job.id]);
  assert.equal(draining.sqlite.prepare('SELECT result FROM prepared_daily_plans WHERE job_id=?').get(job.id).result,JSON.stringify(body));
  await assertDailyContext(db,await readJob(db,job.id));
  await assertDailyContext(draining,await readJob(draining,job.id));
  assert.deepEqual(await applyPreparedDaily(draining,now,undefined,bucket),{failed:0});
  const saved=await readJob(draining,job.id);
  assert.equal(saved.status,'succeeded',JSON.stringify(saved.outcome));
  assert.equal(JSON.parse(saved.outcome).languagePlan.lanes.find(lane=>lane.skill==='listen').status,'saved');
  assert.equal(draining.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans').get().n,0);
  assert.deepEqual(blockedIds(draining),[]);
  assert.deepEqual(draining.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(previous),
    db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(previous));
  assert.deepEqual(draining.sqlite.prepare("SELECT * FROM grades WHERE id='prior-grade'").get(),
    db.sqlite.prepare("SELECT * FROM grades WHERE id='prior-grade'").get());

  await queueDaily(clean,{},now);
  const pendingId=clean.sqlite.prepare('UPDATE ai_jobs SET journey_version=0 WHERE language_plan=1 RETURNING id').get().id;
  assert.deepEqual(blockedIds(clean),[]);
  const prepare=clean.prepare;
  const observed=[];
  const watch=t.mock.method(clean,'prepare',sql=>{
    if (sql.startsWith('UPDATE ai_jobs SET context_snapshot=')) observed.push(blockedIds(clean));
    return prepare(sql);
  });
  const [ordinaryLease]=await leaseJobs(clean,client,capabilities,'test',now,{LANGUAGE_RECALL_PAUSED:'true'});
  watch.mock.restore();
  assert.deepEqual(observed,[[pendingId]]);
  const plain=JSON.parse((await readJob(clean,ordinaryLease.jobId)).context_snapshot);
  assert.equal(plain.languagePlan.lanes.find(lane=>lane.skill==='listen').available,true);
  assert.equal(Object.hasOwn(plain.languagePlan,'recallTarget'),false);
  assert.deepEqual(blockedIds(clean),[]);
  const ordinary=await applyResult(clean,client,ordinaryLease.jobId,ordinaryLease.leaseToken,result(plain,[reading()]),false,now);
  assert.equal(ordinary.status,200);
  assert.equal(ordinary.outcome.languagePlan.lanes.find(lane=>lane.skill==='read').status,'saved');
});

async function seedCachedVoices(db,job,context,entry) {
  const voice=context.tts.voices['de-DE'];
  for (const {audio} of entry.lesson.items) if (audio) for (const variant of ['f','m']) {
    const {hash,voices}=await audioVariant(audio,voice,variant);
    db.sqlite.prepare(`INSERT OR IGNORE INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      VALUES(?,?,?,?,1800,512,?,?,?)`).run(hash,audio.lang,audio.rate,JSON.stringify(voices),'audio/'+hash+'.aac',job.id,now.toISOString());
  }
}
function afterAudioProof(t,db,afterRead) {
  const prepare=db.prepare;
  return t.mock.method(db,'prepare',sql=>{
    const statement=prepare(sql);
    if (!sql.startsWith('SELECT DISTINCT j.id AS job_id')) return statement;
    return {bind(...params){
      const bound=statement.bind(...params);
      return {...bound,all:async()=>{
        const proof=await bound.all();
        await afterRead(proof);
        return proof;
      }};
    }};
  });
}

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
  const run = (policy=readySpeaking,dry=false) => applyResult(db,client,job.id,lease.leaseToken,body,dry,now,undefined,undefined,[],{speaking:policy});
  const dry = await run(readySpeaking,true);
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
  assert.equal(dashboard.items.find(item=>item.speakingId===speakId).speakingSuspended,true);
  const suspended=await readRequestedLanguagePlan(db,learner,subject,now);
  assert.deepEqual(suspended.skills,['read']);
  assert.deepEqual(suspended.blocked.find(lane=>lane.skill==='speak'),{skill:'speak',reason:'call_unavailable'});
  assert.deepEqual(suspended.unavailableIds,[]);
  const resumed=await readRequestedLanguagePlan(db,learner,subject,now,readySpeaking);
  assert.deepEqual(resumed.skills,['read','speak']);
  assert.equal((await todayFor(db,learner,now,learner,null,readySpeaking)).items.find(item=>item.speakingId===speakId).speakingSuspended,undefined);
  assert.deepEqual(await run({}),{...saved,replayed:true});
  await queueDaily(db,{},now);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND learning_day=?').get(subject,day).n,1);
  await finishDailyCron(db,now,false);
  const journal = () => db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs WHERE learning_day=?').get(day);
  const nightly = (await collectAlerts(db,{},now)).filter(alert=>alert.code.startsWith('nightly-'));
  assert.deepEqual(nightly,[]);
  assert.equal(journal().status,'verified');
  assert.deepEqual(JSON.parse(journal().outcome).subjects[0].languageLanes,saved.outcome.languagePlan.lanes);
  const backup = await createBackup(db,learner,now,'synthetic');
  const restored = memoryDb();
  t.after(()=>restored.sqlite.close());
  restored.sqlite.exec(buildRestoreSql(backup));
  await reconcileDailyCron(restored,now);
  assert.deepEqual(restored.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs WHERE learning_day=?').get(day),journal());
  assert.equal((await readSpeakingAssignment(restored,learner,speakId,day)).scenario.locale,'de-DE');
  assert.equal(restored.sqlite.prepare('SELECT completed_at FROM learning_lessons WHERE id=?').get(previous).completed_at,null);
  const id = saved.outcome.subjects[0].lessonIds[0];
  const metadata=JSON.parse(db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE id=?').get(id).payload).sources;
  assert.deepEqual(metadata,[{url:'https://synthetic.example.test/library',title:'Thông báo thử',readScope:'partial',retrievedAt:'2026-03-20T08:00:00.000Z',publishedAt:null}]);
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
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-submit',?,?,'whole-lesson','prior-submit','hash','graded','2026-03-28T15:00:00Z')`).run(learner,previous);
  const prepared = await queuePreparedDaily(db,{},learner,previous,new Date('2026-03-28T17:00:00Z'));
  assert.ok(prepared.created && prepared.id);
  const [,manual] = await Promise.all([
    queueDaily(db,{},now),
    createManualPlan(db,{},learner,requestId,subject,now),
  ]);
  assert.equal(prepared.id,manual.id);
  assert.equal(await readManualPlan(db,'other-learner',requestId),null);
  assert.equal((await createManualPlan(db,{},learner,requestId,subject,new Date('2026-03-30T12:00:00Z'))).id,manual.id);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND learning_day=?').get(subject,day).n,1);
});

test('a targeted first skill split preserves yesterday’s unfinished primary and cannot be repeated',async t=>{
  const db=setup(t);
  const old=await insertLessonV2(db,{learnerId:learner,subjectId:subject,day:yesterday,lesson:lessonPackage(germanLesson)});
  const load=()=>db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(old);
  const before=load();
  await queueDaily(db,{},now);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE purpose='daily'").get().n,0);
  await assert.rejects(createManualPlan(db,{},'other-learner',crypto.randomUUID(),subject,now,true),{status:404});
  const requestId=crypto.randomUUID();
  const manual=await createManualPlan(db,{},learner,requestId,subject,now,true);
  assert.ok(manual.created && manual.id);
  const again=await createManualPlan(db,{},learner,requestId,subject,now,true);
  assert.equal(again.id,manual.id);
  assert.equal(again.created,false);
  const [lease]=await leaseJobs(db,client,{...request,capabilities:request.capabilities.filter(value=>value!=='language-scenario-v1')},'test',now);
  assert.equal(lease.jobId,manual.id);
  const job=await readJob(db,manual.id);
  const context=JSON.parse(job.context_snapshot);
  assert.equal(job.ref_id,old);
  assert.equal(context.languagePlan.lanes.find(l=>l.skill==='read').available,true);
  assert.equal(context.languagePlan.lanes.find(l=>l.skill==='speak').reason,'call_unavailable');
  const saved=await applyResult(db,client,job.id,lease.leaseToken,result(context,[reading()]),false,now);
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal(saved.outcome.languagePlan.lanes.filter(l=>l.status==='saved').length,1);
  assert.deepEqual(load(),before);
  await assert.rejects(createManualPlan(db,{},learner,crypto.randomUUID(),subject,now,true),{status:409});
});

test('learner skill request coalesces with management and preserves the earlier lesson',async t=>{
  const db=setup(t);
  const old=await insertLessonV2(db,{learnerId:learner,subjectId:subject,day:yesterday,lesson:lessonPackage(germanLesson)});
  const load=()=>db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(old);
  const before=load();
  const env={OPENAI_ENABLED:'true'};
  await assert.rejects(requestLanguagePlan(db,env,'someone-else',subject,now),{status:404});
  await assert.rejects(requestLanguagePlan(db,{},learner,subject,now),{status:503});
  assert.equal(await readRequestedLanguagePlan(db,learner,subject,now),null);
  const [first,again]=await Promise.all([
    requestLanguagePlan(db,env,learner,subject,now),
    requestLanguagePlan(db,env,learner,subject,now),
  ]);
  assert.equal(first.id,again.id);
  assert.deepEqual(first.skills,[]);
  assert.equal((await createManualPlan(db,env,learner,crypto.randomUUID(),subject,now,true)).id,first.id);
  const job=await readJob(db,first.id);
  assert.equal(job.ref_id,old);
  assert.equal(job.language_plan,1);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE learning_day=?").get(day).n,1);
  assert.deepEqual(load(),before);
});
test('learner skill request refuses same-day primary and never routes a general notebook',async t=>{
  const db=setup(t);
  await insertLessonV2(db,{learnerId:learner,subjectId:subject,day,lesson:lessonPackage(germanLesson)});
  const env={OPENAI_ENABLED:'true'};
  await assert.rejects(requestLanguagePlan(db,env,learner,subject,now),{status:409});
  db.sqlite.prepare("UPDATE subjects SET learning_purpose='knowledge',target_language=NULL WHERE id=?").run(subject);
  await assert.rejects(requestLanguagePlan(db,env,learner,subject,now),{status:404});
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE learning_day=?").get(day).n,0);
});

test('an uncertain call blocks only Speak in a normal language job',async t=>{
  const db=setup(t);
  const started=now.getTime()-600000;
  db.sqlite.prepare(`INSERT INTO speaking_calls
    (id,learner_id,subject_id,request_id,request_hash,scenario,consent_version,learning_day,started_at,deadline_at,status)
    VALUES ('old-unknown',?,?,'synthetic-request','fixture','{}',1,?,?,?,'uncertain')`)
    .run(learner,subject,day,started,started+300000);
  const receipt=await requestLanguagePlan(db,{OPENAI_ENABLED:'true'},learner,subject,now);
  const {job,lease,context}=await start(db);
  assert.equal(receipt.id,job.id);
  assert.equal(context.languagePlan.lanes.find(l=>l.skill==='speak').reason,'call_unavailable');
  assert.equal(context.languagePlan.lanes.find(l=>l.skill==='read').reason,'eligible');
  const saved=await applyResult(db,client,job.id,lease.leaseToken,result(context,[reading()]),false,now);
  assert.equal(saved.status,200,JSON.stringify(saved));
  const checked=await readRequestedLanguagePlan(db,learner,subject,now);
  assert.deepEqual(checked.skills,['read']);
  assert.ok(checked.blocked.some(l=>l.skill==='speak' && l.reason==='call_unavailable'));
  assert.equal(db.sqlite.prepare("SELECT status FROM speaking_calls WHERE id='old-unknown'").get().status,'uncertain');
});

test('the first skill split refuses a primary assigned today',async t=>{
  const db=setup(t);
  await insertLessonV2(db,{learnerId:learner,subjectId:subject,day,lesson:lessonPackage(germanLesson)});
  await assert.rejects(createManualPlan(db,{},learner,crypto.randomUUID(),subject,now,true),{status:409});
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE purpose='daily'").get().n,0);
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
  const previousWorker = db.sqlite.prepare(`UPDATE ai_jobs SET status='failed',
    result_hash=(SELECT result_hash FROM prepared_daily_plans WHERE job_id=ai_jobs.id),
    outcome=json_object('reason','prepared_invalid') WHERE id=? AND status='leased'`).run(job.id);
  assert.equal(previousWorker.changes,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans WHERE job_id=?').get(job.id).n,1);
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

test('loss of one prepared audio object requeues the same language job without losing a valid new Read',async t=>{
  const db=setup(t);
  const previous=await insertLessonV2(db,{learnerId:learner,subjectId:subject,day:yesterday,lesson:lessonPackage(germanLesson)});
  db.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-03-28T15:00:00Z' WHERE id=?").run(previous);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-submit',?,?,'whole-lesson','prior-submit','hash','graded','2026-03-28T15:00:00Z')`).run(learner,previous);
  const before=new Date('2026-03-28T17:00:00Z');
  const {id}=await queuePreparedDaily(db,{},learner,previous,before);
  const input={...request,capabilities:[...request.capabilities,'tts'],ttsVoices:openAiLanguageVoices};
  const [lease]=await leaseJobs(db,client,input,'test',before);
  const job=await readJob(db,id);
  const context=JSON.parse(job.context_snapshot);
  const listeningEntry=listening();
  await seedCachedVoices(db,job,context,listeningEntry);
  const missing=db.sqlite.prepare('SELECT r2_key FROM audio_assets LIMIT 1').get().r2_key;
  const fullBucket={head:async()=>({size:512})};
  const brokenBucket={head:async key=>key===missing ? null : {size:512}};
  const prepared=await applyResult(db,client,id,lease.leaseToken,result(context,[reading(),listeningEntry]),false,before,undefined,fullBucket);
  assert.deepEqual(prepared.outcome,{prepared:true});
  db.sqlite.prepare("UPDATE ai_jobs SET openai_calls=1 WHERE id=?").run(id);
  assert.deepEqual(await applyPreparedDaily(db,now,undefined,brokenBucket),{failed:0});
  assert.equal((await readJob(db,id)).status,'queued');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM language_assignments WHERE job_id=?').get(id).n,0);
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  let calls=0;
  const env={DB:db,UPLOADS:brokenBucket,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture'};
  db.sqlite.prepare("UPDATE ai_jobs SET speech_calls=12 WHERE id=?").run(id);
  await consumeOpenAi({messages:[{body:{jobId:id},ack:()=>{},retry:()=>assert.fail('unexpected retry')}]},env,()=>'',
    async(url,request)=>{
      assert.equal(url,'https://api.openai.com/v1/responses');
      calls++;
      const schema=JSON.parse(JSON.parse(request.body).input.split('\n')[1]);
      assert.ok(!schema.properties.languagePlan.properties.assignments.items.oneOf.some(branch=>branch.properties.skill.const==='listen'));
      const snapshot=JSON.parse((await readJob(db,id)).context_snapshot);
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result(snapshot,[reading()]))}]}]});
    });
  assert.equal(calls,1);
  const saved=await readJob(db,id);
  assert.equal(saved.status,'succeeded');
  assert.equal(db.sqlite.prepare('SELECT openai_calls FROM ai_jobs WHERE id=?').get(id).openai_calls,2);
  assert.equal(JSON.parse(saved.outcome).languagePlan.lanes.find(lane=>lane.skill==='listen').status,'ineligible');
});

for (const [label, policy, offered] of [
  ['room absent',{...readySpeaking,SPEAKING_ROOM:undefined},false],
  ['retention configuration withdrawn',{...readySpeaking,SPEAKING_OWNER_RETENTION:'different-retention'},false],
  ['synthetic ready control',readySpeaking,true],
]) test(`the actual Queue independently gates Speak and persists Read (${label})`,async t=>{
  const db=setup(t);
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  const env={DB:db,...policy};
  await queueDaily(db,env,now);
  const job=db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(subject);
  let calls=0,acks=0;
  await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>acks++,retry:()=>assert.fail('unexpected retry')}]},env,()=>'',
    async (url,input)=>{
      assert.equal(url,'https://api.openai.com/v1/responses');
      calls++;
      const request=JSON.parse(input.body);
      assert.match(request.instructions,/sourceIds/);
      const context=JSON.parse((await readJob(db,job.id)).context_snapshot);
      const lane=context.languagePlan.lanes.find(lane=>lane.skill==='speak');
      assert.equal(lane.reason,offered ? 'eligible' : 'call_unavailable');
      const body=result(context,offered ? [reading(),speaking()] : [reading()]);
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(body)}]}]});
    });
  assert.equal(calls,1);
  assert.equal(acks,1);
  assert.deepEqual(JSON.parse((await readJob(db,job.id)).outcome).languagePlan.lanes
    .filter(lane=>lane.status==='saved').map(lane=>lane.skill),offered ? ['read','speak'] : ['read']);
});

test('Queue preflights both audio variants before spending and retries an affordable set on the same job',async t=>{
  const db=setup(t);
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',OPENAI_SPEECH_MAX_PER_JOB:'4',UPLOADS:{head:async()=>null}};
  await queueDaily(db,env,now);
  const job=db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(subject);
  let planCalls=0,speechCalls=0,acks=0;
  await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>acks++,retry:()=>assert.fail('unexpected retry')}]},env,()=>'',
    async (url,input)=>{
      if (url==='https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini') {
        speechCalls++;
        return new Response(null,{status:500});
      }
      planCalls++;
      const request=JSON.parse(input.body);
      if (planCalls===2) assert.match(request.input,/Rút ngắn hội thoại hoặc bỏ bài Nghe/);
      const context=JSON.parse((await readJob(db,job.id)).context_snapshot);
      const body=result(context,planCalls===1 ? [reading(),listening()] : [reading()]);
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(body)}]}]});
    });
  assert.equal(acks,1);
  assert.equal(planCalls,2);
  assert.equal(speechCalls,0);
  assert.equal((await readJob(db,job.id)).status,'succeeded');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=?').get(subject).n,1);
});

for (const [locale, failure, expectedSpeech, succeeds] of [
  ['de-DE','text mismatch',6,true],
  ['zh-CN','text mismatch',6,true],
  ['de-DE','provider unavailable',6,true],
  ['de-DE','wrong response',6,false],
  ['de-DE','wrong stream',6,false],
  ['de-DE','invalid transcript',6,false],
  ['de-DE','missing transcript',6,false],
  ['de-DE','partial audio',6,false],
  ['de-DE','storage',6,false],
  ['de-DE','privacy',0,false],
  ['de-DE','exhausted rounds',6,false],
  ['de-DE','stale context',6,false],
  ['de-DE','invalid retained text',6,false],
]) test(`standalone audio isolation (${locale}, ${failure})`,async t=>{
  const db=setup(t,locale,'0054');
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  const objects=new Map();
  const bucket={
    head:async key=>objects.get(key)??null,
    put:async (key,bytes,options)=>{
      if (failure==='storage' && objects.size) throw new Error('synthetic R2 failure');
      const object={key,version:crypto.randomUUID(),size:bytes.byteLength,customMetadata:options.customMetadata};
      objects.set(key,object);
      return object;
    },
  };
  const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',
    OPENAI_REALTIME_TTS_SUBJECT_IDS:subject,UPLOADS:bucket};
  await queueDaily(db,env,now);
  const {id}=db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(subject);
  db.sqlite.prepare('UPDATE ai_jobs SET journey_version=1,openai_calls=? WHERE id=?')
    .run(Number(failure==='exhausted rounds'),id);
  const read=appointmentStep('read',{skill});
  read.sourceIds=['library-source'];
  const write=appointmentStep('write',{skill});
  if (failure==='invalid retained text') read.sourceIds=['invalid-source'];
  const listen=appointmentStep('write',{skill,label:'Nghe lời nhắn'});
  listen.skill='listen';
  delete listen.lesson.gradingMode;
  const item=structuredClone(listeningLesson.items[0]);
  item.skills=[skill];
  item.prompt='Nghe lời nhắn ở Stadtbibliothek và chọn thời gian.';
  item.estMinutes=5;
  item.audio.lang=locale;
  if (locale==='zh-CN') ['明天八点可以吗？','九点见面吧。','好，九点见。']
    .forEach((line,index)=>{item.audio.lines[index].text=line;});
  if (failure==='privacy') item.audio.lines[0].text='demo-private@example.test';
  listen.lesson.items=[item];
  let planCalls=0,speechCalls=0,acks=0,retries=0;
  const messages=[{body:{jobId:id},ack:()=>acks++,retry:()=>retries++}];
  const run=()=>consumeOpenAi({messages},env,()=>'synthetic',async url=>{
    if (url==='https://api.openai.com/v1/responses') {
      planCalls++;
      const context=JSON.parse((await readJob(db,id)).context_snapshot);
      assert.equal(context.languagePlan.priority,'read');
      const json=journeyResult(context,[read,listen,write],scenario);
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(json)}]}]});
    }
    assert.equal(url,'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    const rejectTurn=++speechCalls===4;
    if (rejectTurn && failure==='provider unavailable') return new Response(null,{status:503});
    const listeners=new Map();
    const emit=value=>queueMicrotask(()=>listeners.get('message')?.({data:JSON.stringify(value)}));
    return {status:101,webSocket:{
      addEventListener:(type,fn)=>listeners.set(type,fn),
      removeEventListener:type=>listeners.delete(type),
      accept:()=>emit({type:'session.created'}),
      close:()=>{},
      send(data){
        const event=JSON.parse(data);
        if (event.type==='session.update') return emit({type:'session.updated',session:event.session});
        assert.equal(event.type,'response.create');
        const stream={response_id:'response',item_id:'item',output_index:0,content_index:0};
        const text=event.response.input[0].content[0].text;
        const alteredStream={...stream,
          ...(rejectTurn && failure==='wrong response' && {response_id:'other-response'}),
          ...(rejectTurn && failure==='wrong stream' && {item_id:'other-item'})};
        emit({type:'response.created',response:{id:'response'}});
        emit({type:'response.output_audio.delta',delta:Buffer.alloc(48_000,1).toString('base64'),...stream});
        if (!(rejectTurn && failure==='partial audio')) emit({type:'response.output_audio.done',...stream});
        if (!(rejectTurn && failure==='missing transcript')) emit({
          type:'response.output_audio_transcript.done',...alteredStream,
          transcript:rejectTurn && failure!=='storage' ? (failure==='invalid transcript' ? 42 : text+'!') : text,
        });
        if (rejectTurn && failure==='stale context')
          db.sqlite.prepare('UPDATE subjects SET revision=revision+1 WHERE id=?').run(subject);
        emit({type:'response.done',response:{id:'response',status:'completed'}});
      },
    }};
  });
  await run();
  const saved=await readJob(db,id);
  assert.equal(saved.status,succeeds ? 'succeeded' : failure==='stale context' ? 'queued' : 'failed',saved.error);
  assert.equal(saved.openai_calls,failure==='exhausted rounds' ? 2 : 1);
  assert.equal(saved.speech_calls,expectedSpeech);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE language_skill='listen'").get().n,0);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM lesson_items WHERE stimulus='audio'").get().n,0);
  const textLessons=db.sqlite.prepare('SELECT language_skill,payload FROM learning_lessons ORDER BY language_skill').all();
  assert.deepEqual(textLessons.map(row=>row.language_skill),succeeds ? ['read','write'] : []);
  if (failure==='stale context') {
    assert.deepEqual({acks,retries,planCalls,speechCalls},{acks:0,retries:1,planCalls:1,speechCalls:expectedSpeech});
    return;
  }
  if (succeeds) {
    assert.equal(objects.size,1,'only the already completed internal voice may remain cached');
    for (const [index,draft] of [read,write].entries())
      assert.deepEqual(JSON.parse(textLessons[index].payload).items,draft.lesson.items);
    const {lanes,journey}=JSON.parse(saved.outcome).languagePlan;
    assert.deepEqual(lanes.find(lane=>lane.skill==='listen'),{skill:'listen',status:'not_selected',
      reason:'Chưa tạo được âm thanh. Bỏ qua phần Nghe trong lượt này.',assignmentId:null,readerLessonId:null});
    assert.deepEqual(journey.steps,[read,write].map(draft=>({label:draft.label,optional:false,
      assignmentId:lanes.find(lane=>lane.skill===draft.skill).assignmentId})));
    assert.deepEqual(db.sqlite.prepare('SELECT ordinal,label,optional FROM language_journey_steps ORDER BY ordinal').all()
      .map(row=>({...row})),[read,write].map((draft,ordinal)=>({ordinal,label:draft.label,optional:0})));
  }
  await run();
  assert.equal(acks,2);
  assert.equal(retries,0);
  assert.equal(planCalls,1);
  assert.equal(speechCalls,expectedSpeech);
  assert.equal((await readJob(db,id)).outcome,saved.outcome);
});

test('built-in Queue classifies non-plan envelopes before reading TTS scope',async t=>{
  const db=setup(t);
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',UPLOADS:{head:async()=>null}};
  db.sqlite.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
    INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at)
    SELECT 'scope-'||i,?,'Sổ thử '||i,'skill','paused',?,'t','t' FROM n`).run(learner,learner);
  const prepare=db.prepare,reads=[];
  t.mock.method(db,'prepare',sql=>{
    if (sql.includes('LEFT JOIN ai_subject_controls c ON c.subject_id=s.id')) reads.push(sql);
    return prepare(sql);
  });
  const message=body=>({body,ack:()=>{},retry:()=>{}});
  await consumeOpenAi({messages:[
    message({jobId:'malformed'}),message({jobId:'job_00000000000000000000'}),
    message({tutorTurnId:'tur_00000000-0000-0000-0000-000000000000'}),
    message({calibrationJobId:'cal_00000000-0000-0000-0000-000000000000'}),
  ]},env,()=>'',async()=>assert.fail('provider request'),'synthetic tutor prompt');
  assert.deepEqual(reads,[]);
  await queueDaily(db,env,now);
  const job=db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(subject);
  await consumeOpenAi({messages:[message({jobId:job.id})]},env,()=>'',
    async (url)=>{
      assert.equal(url,'https://api.openai.com/v1/responses');
      const context=JSON.parse((await readJob(db,job.id)).context_snapshot);
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result(context,[reading()]))}]}]});
    });
  assert.equal((await readJob(db,job.id)).status,'succeeded');
  assert.equal(reads.length,1);
  assert.match(reads[0],/WHERE s.id=\?/);
});

test('flagged Queue saves normal and slow multi-turn WAV variants above 1 MiB without extra replay spend',async t=>{
  const db=setup(t);
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  const objects=new Map();
  const bucket={
    head:async key=>objects.get(key)??null,
    put:async (key,bytes,options)=>{
      assert.equal(options.httpMetadata.contentType,'audio/wav');
      assert.ok(pcmWavDurationMs(bytes)>21_800);
      if(objects.has(key)) return null;
      const object={key,version:crypto.randomUUID(),size:bytes.byteLength,customMetadata:options.customMetadata};
      objects.set(key,object);
      return object;
    },
  };
  const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',
    OPENAI_REALTIME_TTS_SUBJECT_IDS:subject,UPLOADS:bucket};
  db.sqlite.prepare("UPDATE subjects SET limits=json_set(limits,'$.maxDifficulty',4) WHERE id=?").run(subject);
  await queueDaily(db,env,now);
  const job=db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(subject);
  let acks=0,turns=0;
  const entry=listening();
  entry.lesson.items[0].difficulty=4;
  entry.lesson.items[0].audio.rate=1;
  entry.lesson.items[1].difficulty=3;
  entry.lesson.items[1].audio.rate=.9;
  const turnsText=[
    'Können wir uns morgen nach dem Unterricht vor der Bibliothek am Eingang treffen?',
    'Lieber um drei, dann können wir in Ruhe das Paket und die Bücher abholen.',
    'Ja, das passt. Ich warte dort am Eingang und bringe die Liste mit.',
  ];
  for (const item of entry.lesson.items.filter(item=>item.audio)) {
    item.audio.lines.forEach((line,index)=>{line.text=turnsText[index];});
  }
  const messages=[{body:{jobId:job.id},ack:()=>acks++,retry:()=>assert.fail('queue retry')}];
  const fetcher=async url=>{
    if(url.endsWith('/responses')) {
      const context=JSON.parse((await readJob(db,job.id)).context_snapshot);
      assert.deepEqual(context.tts.voices,openAiRealtimeLanguageVoices);
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result(context,[entry]))}]}]});
    }
    assert.equal(url,'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    turns++;
    const listeners=new Map();
    let speed;
    const emit=value=>queueMicrotask(()=>listeners.get('message')?.({data:JSON.stringify(value)}));
    return {status:101,webSocket:{
      addEventListener:(type,fn)=>listeners.set(type,fn),
      removeEventListener:type=>listeners.delete(type),
      accept:()=>emit({type:'session.created'}),
      close:()=>{},
      send(data){
        const event=JSON.parse(data);
        if(event.type==='session.update') {
          speed=event.session.audio.output.speed;
          return emit({type:'session.updated',session:event.session});
        }
        assert.equal(event.type,'response.create');
        const stream={response_id:'fixture-response',item_id:'fixture-item',output_index:0,content_index:0};
        emit({type:'response.created',response:{id:stream.response_id}});
        const second=Buffer.alloc(48_000,1).toString('base64');
        for (let i=0;i<(speed===1 ? 12 : 15);i++) emit({type:'response.output_audio.delta',delta:second,...stream});
        emit({type:'response.output_audio.done',...stream});
        emit({type:'response.output_audio_transcript.done',transcript:event.response.input[0].content[0].text,...stream});
        emit({type:'response.done',response:{id:stream.response_id,status:'completed'}});
      },
    }};
  };
  const run=()=>consumeOpenAi({messages},env,()=>'synthetic',fetcher);
  await run();
  const saved=await readJob(db,job.id);
  assert.equal(saved.status,'succeeded',saved.error);
  assert.equal(JSON.parse(saved.outcome).languagePlan.lanes.find(lane=>lane.skill==='listen').status,'saved');
  assert.equal(objects.size,4);
  assert.deepEqual([...objects.values()].map(object=>Number(object.customMetadata.durationMs)).sort((a,b)=>a-b), [36_800,36_800,45_800,45_800]);
  assert.equal(turns,12);
  assert.equal(saved.speech_calls,12);
  await run();
  assert.equal(acks,2);
  assert.equal(turns,12);
  assert.equal((await readJob(db,job.id)).speech_calls,12);
  assert.equal((await readJob(db,job.id)).outcome,saved.outcome);
});

test('Read is omitted when no opened material is available and a claimed source ID cannot be invented',async t=>{
  const db=setup(t);
  const {job,lease,context}=await start(db);
  const claimed=reading();
  claimed.sourceIds=['unverified'];
  const invalid=await applyResult(db,client,job.id,lease.leaseToken,result(context,[claimed]),true,now);
  assert.ok(invalid.errors.some(error=>error.code==='language_reading'));
  const unavailable=setup(t);
  unavailable.sqlite.prepare("UPDATE knowledge_sources SET read_scope='abstract'").run();
  const {context:noMaterial}=await start(unavailable);
  assert.deepEqual(noMaterial.languagePlan.readingSources,[]);
  assert.equal(noMaterial.languagePlan.lanes[0].reason,'no_source');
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

for (const mode of ['legacy optional','legacy Listen only','priority Listen','optional call after Listen'])
  test(`standalone audio isolation keeps the result boundary (${mode})`,async t=>{
    const db=setup(t);
    const {lease,context}=await start(db,{...request,capabilities:[...request.capabilities,'tts'],ttsVoices:openAiLanguageVoices});
    const required=mode==='legacy Listen only' || mode==='priority Listen';
    const journey=mode==='priority Listen' || mode==='optional call after Listen';
    const read=journey ? appointmentStep('read',{skill}) : reading();
    const listen={...listening(),...(journey && {label:'Nghe',anchor:read.anchor})};
    const call={...speaking(),label:'Nói'};
    if (journey) Object.assign(context.languagePlan,{protocol:2,priority:required ? 'listen' : 'read',speakingTopic:call.scenario});
    const drafts=required ? [listen,...(journey ? [read,call] : [])] : [read,listen,...(journey ? [call] : [])];
    const json=journey ? journeyResult(context,drafts) : result(context,drafts);
    let runs=0,preparations=0,checks=0;
    const failures=[],submissions=[];
    const outcome=await processJob({
      context:async()=>context,checkPlan:async()=>checks++,heartbeat:async()=>{},
      result:async (_lease,body,dry)=>{
        submissions.push({body,dry});
        return {status:200};
      },
      state:async()=>({status:'succeeded'}),
      fail:async (_lease,_reason,retryable)=>failures.push(retryable),
    },lease,{name:'synthetic',run:async function () {runs++;return {json,usage:json.usage};}},
    {getPrompt:()=>'',prepareAudio:async function () {
      preparations++;
      throw Object.assign(new Error('synthetic speech failure'),{
        optionalListeningRecoverable:true,diagnostic:{path:`/languagePlan/assignments/${drafts.indexOf(listen)}/lesson/items/0/audio/lines/0/text`},
      });
    }});
    assert.deepEqual({runs,preparations,checks},{runs:1,preparations:1,checks:required ? 1 : 2});
    assert.equal(outcome.status,required ? 'failed' : 'succeeded');
    assert.deepEqual(failures,required ? [false] : []);
    assert.deepEqual(submissions.map(entry=>entry.dry),required ? [] : [true,false]);
    if (!required) {
      assert.deepEqual(submissions[0].body,submissions[1].body);
      assert.deepEqual(submissions[1].body.languagePlan.assignments.map(entry=>entry.skill),journey ? ['read','speak'] : ['read']);
      if (journey) assert.deepEqual(submissions[1].body.languagePlan.assignments[1],call);
    }
  });

test('all four language lanes fit one guarded batch and Listen requires both cached voices',async t=>{
  const db = setup(t);
  const requested=await requestLanguagePlan(db,{OPENAI_ENABLED:'true'},learner,subject,now);
  await beginDailyCron(db,{},now);
  const {job,lease,context} = await start(db,{...request,capabilities:[...request.capabilities,'tts'],ttsVoices:openAiLanguageVoices});
  assert.equal(requested.id,job.id);
  assert.deepEqual(requested.skills,[]);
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
  const listeningEntry = listening();
  const selected = [reading(),{type:'reader',skill:'write',lesson:writingLesson},listeningEntry,speaking()];
  const bucket = {head:async()=>({size:512})};
  const apply = (body,dry=true) => applyResult(db,client,job.id,lease.leaseToken,body,dry,now,undefined,bucket,[],{speaking:readySpeaking});
  const missing = await apply(result(context,selected));
  assert.equal(missing.status,422);
  assert.ok(missing.errors.some(error=>error.code==='language_audio_missing'),JSON.stringify(missing));
  const counts = {heads:0};
  t.mock.method(bucket,'head',async()=>{counts.heads++;return {size:512};});
  await seedCachedVoices(db,job,context,listeningEntry);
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
  await finishDailyCron(db,now,false);
  let saved;
  let applyHeads=0;
  const race=afterAudioProof(t,db,async proof=>{
    if (!saved) {
      assert.equal(proof.results.length,0);
      saved=await apply(result(context,selected),false);
      applyHeads=counts.heads;
    }
  });
  const concurrentAlerts=await collectAlerts(db,{UPLOADS:bucket},now);
  race.mock.restore();
  assert.ok(!concurrentAlerts.some(alert=>alert.code.startsWith('nightly-')));
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal(saved.outcome.languagePlan.lanes.filter(lane=>lane.status==='saved').length,4);
  const receipt=await readRequestedLanguagePlan(db,learner,subject,now,readySpeaking);
  assert.deepEqual(receipt.skills.toSorted(),['listen','read','speak','write']);
  assert.equal(receipt.id,requested.id);
  assert.equal(saved.outcome.subjects[0].lessonIds.length,3);
  assert.equal(applyHeads,4);
  assert.ok(statements.length<=15, 'atomic statements '+statements.length);
  assert.ok(Math.max(...statements.map(statement=>statement.params.length))<100);
  const lanes = () => JSON.parse(db.sqlite.prepare('SELECT outcome FROM daily_cron_runs WHERE learning_day=?').get(day).outcome).subjects[0].languageLanes;
  assert.ok(lanes().every(lane=>lane.status==='saved'));
  const listeningId=saved.outcome.languagePlan.lanes.find(lane=>lane.skill==='listen').readerLessonId;
  const absentKey=db.sqlite.prepare('SELECT r2_key FROM audio_assets LIMIT 1').get().r2_key;
  bucket.head=async key=>key===absentKey ? null : {size:512};
  const storageAlerts=await collectAlerts(db,{UPLOADS:bucket},now);
  assert.ok(storageAlerts.some(alert=>alert.code==='nightly-plan-missing'));
  assert.equal(lanes().find(lane=>lane.skill==='listen').status,'missing');
  const missingAudio = await readRequestedLanguagePlan(db,learner,subject,now);
  assert.ok(!missingAudio.skills.includes('listen'));
  assert.ok(missingAudio.unavailableIds.includes(listeningId));
  bucket.head=async()=>({size:512});
  db.sqlite.prepare("UPDATE lesson_items SET audio_hash_m=audio_hash_f WHERE lesson_id=? AND audio_hash_m IS NOT NULL").run(listeningId);
  await reconcileDailyCron(db,now,bucket);
  assert.equal(lanes().find(lane=>lane.skill==='listen').status,'missing');
  const readingId=saved.outcome.languagePlan.lanes.find(lane=>lane.skill==='read').readerLessonId;
  db.sqlite.prepare("DELETE FROM lesson_items WHERE lesson_id=? AND item_id='i1'").run(readingId);
  await reconcileDailyCron(db,now,bucket);
  assert.equal(lanes().find(lane=>lane.skill==='read').status,'missing');
  assert.ok(!(await readRequestedLanguagePlan(db,learner,subject,now)).skills.includes('read'));
});

test('a later Berlin maintenance tick reports the missing notebook after two competing audio receipts',async t=>{
  const db=setup(t);
  const alternateSubjects=['sub_bbbbbbbbbbbbbbbbbbbb','sub_cccccccccccccccccccc'];
  for (const id of alternateSubjects) {
    db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
      VALUES(?,?,?,'skill','active','language','de-DE',?,'t','t')`).run(id,learner,'Sổ ngôn ngữ '+id.at(-1),learner);
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES(?,?,?,'synthetic-language','Kỹ năng thử','active','user','t','t')`).run(id.replace('sub_','sk_'),id,learner);
  }
  db.sqlite.exec("INSERT INTO user(id,name,email,role,status,updated_at) VALUES('fixture-admin','Demo admin','admin@example.test','admin','active',1)");
  await beginDailyCron(db,{},now);
  await queueDaily(db,{},now);
  const bucket={head:async()=>({size:512})};
  const saves=[];
  for (const id of alternateSubjects) {
    const [lease]=await leaseJobs(db,client,{...request,subjectIds:[id],capabilities:[...request.capabilities,'tts'],ttsVoices:openAiLanguageVoices},'test',now);
    const job=await readJob(db,lease.jobId);
    const context=JSON.parse(job.context_snapshot);
    const entry=listening();
    const skillId=id.replace('sub_','sk_');
    entry.lesson.targetSkills=[skillId];
    entry.lesson.reasonRefs=[skillId];
    entry.lesson.items=entry.lesson.items.map(item=>({...item,skills:[skillId],
      ...(item.rubric && {rubric:item.rubric.map(rule=>({...rule,skill:skillId}))})}));
    await seedCachedVoices(db,job,context,entry);
    saves.push(async()=>{
      const applied=await applyResult(db,client,job.id,lease.leaseToken,result(context,[entry]),false,now,undefined,bucket);
      assert.equal(applied.status,200,JSON.stringify(applied));
    });
  }
  await finishDailyCron(db,now,false);
  const previousJournal=db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs WHERE learning_day=?').get(day);
  const race=afterAudioProof(t,db,async()=>await saves.shift()?.());
  const opts={UPLOADS:bucket,RESEND_API_KEY:'synthetic-fixture',EMAIL_FROM:'Demo <out@example.test>'};
  const first=await collectAlerts(db,opts,now);
  race.mock.restore();
  assert.equal(saves.length,0);
  assert.ok(!first.some(alert=>alert.code.startsWith('nightly-')));
  const journal=()=>db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs WHERE learning_day=?').get(day);
  assert.equal(journal().status,previousJournal.status);
  assert.equal(JSON.parse(journal().outcome).audioAlertRetry,1);
  const later=new Date(now.getTime()+5*60000);
  await reconcileDailyCron(db,later,bucket);
  assert.equal(JSON.parse(journal().outcome).audioAlertRetry,1);
  const sent=[];
  const mail=async(_url,init)=>{sent.push(JSON.parse(init.body).html);return Response.json({id:'synthetic-email'});};
  assert.equal((await sendPendingNightlyAlertDigest(db,opts,later,mail)).sent,true);
  assert.equal(sent.filter(message=>message.includes('Có 1 sổ chưa được soạn bài')).length,1);
  assert.deepEqual(JSON.parse(journal().outcome).subjects.filter(row=>row.status==='missing').map(row=>row.subjectId),[subject]);
  assert.equal(JSON.parse(journal().outcome).audioAlertRetry,undefined);
  assert.equal((await sendPendingNightlyAlertDigest(db,opts,later,mail)).sent,false);
});

test('a Knowledge API source with a UTC offset remains eligible and uses normalized reading metadata',async t=>{
  const db=setup(t);
  const principal={clientId:'synthetic-source-api'};
  const version=await stage(db,principal,'Nguồn chính thức thử');
  const source=await upsertSource(db,principal,{versionId:version.id,clientChangeId:'offset-example',
    source:{url:'https://synthetic.example.test/hours',title:'Giờ thư viện thử',publisher:'Thư viện thử',sourceType:'official_doc',
      readScope:'full',retrievedAt:'2026-03-20T09:00:00+01:00',language:'de'},
    notes:[{heading:'Ngôn ngữ',body:'Giờ mở cửa thư viện thử vào thứ Ba.'}],links:[{subjectId:subject}]});
  db.sqlite.exec("UPDATE knowledge_versions SET status='superseded' WHERE status='active'");
  db.sqlite.prepare("UPDATE knowledge_versions SET status='active' WHERE id=?").run(version.id);
  const {job,lease,context}=await start(db);
  const metadata=context.languagePlan.readingSources.find(item=>item.id===source.sourceId);
  assert.equal(metadata.retrievedAt,'2026-03-20T08:00:00.000Z');
  const entry=reading();
  entry.sourceIds=[source.sourceId];
  assert.equal((await applyResult(db,client,job.id,lease.leaseToken,result(context,[entry]),false,now)).status,200);
});

test('a Speak-only outcome is successful with no reader and fences prior Worker singleton writes', async t => {
  const db = setup(t);
  await beginDailyCron(db,{},now);
  const {job,lease,context} = await start(db);
  const saved = await applyResult(db,client,job.id,lease.leaseToken,result(context,[speaking()]),false,now,undefined,undefined,[],{speaking:readySpeaking});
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
  const saved = await applyResult(db,client,job.id,lease.leaseToken,result(context,[]),false,now,undefined,undefined,[],{speaking:readySpeaking});
  assert.equal(saved.status,200);
  assert.equal((await readJob(db,job.id)).status,'cancelled');
  assert.equal(saved.outcome.languagePlan.lanes.filter(lane=>lane.status==='not_selected').length,3);
  assert.equal(saved.outcome.languagePlan.lanes.filter(lane=>lane.status==='ineligible').length,1);
});

for (const change of ['notebook scope','active version','owned link']) {
  test(`v1 daily Realtime has zero Speech reservations when ${change} changes after generation`,async t=>{
    const db = setup(t);
    t.mock.timers.enable({apis:['Date'],now});
    db.setSqlClock(now);
    const env = {DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',
      OPENAI_REALTIME_TTS_SUBJECT_IDS:subject,UPLOADS:{head:async()=>null}};
    await queueDaily(db,env,now);
    const {id} = db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(subject);
    let injected = false;
    const batch = db.batch;
    t.mock.method(db,'batch',statements=>{
      if (!injected && statements[0]?.sql.includes('UPDATE ai_jobs SET speech_calls=')) {
        injected = true;
        if (change==='notebook scope') db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
        else if (change==='active version') db.sqlite.exec(`UPDATE knowledge_versions SET status='superseded' WHERE seq=1;
          INSERT INTO knowledge_versions(seq,id,status,parent_seq,created_by,reason,created_at)
          VALUES(2,'synthetic-v2','active',1,'fixture','updated corpus','t')`);
        else db.sqlite.exec("UPDATE knowledge_links SET removed_seq=1 WHERE note_id='library-note'");
      }
      return batch(statements);
    });
    let textCalls = 0;
    let speechCalls = 0;
    await consumeOpenAi({messages:[{body:{jobId:id},ack:()=>{},retry:()=>{}}]},env,()=>'Synthetic',
      async url=>{
        if (url!=='https://api.openai.com/v1/responses') {
          speechCalls++;
          return new Response(null,{status:503});
        }
        textCalls++;
        const context = JSON.parse((await readJob(db,id)).context_snapshot);
        assert.equal(context.languagePlan.protocol,1);
        assert.deepEqual(context.languagePlan.readingSources.map(source=>source.id),['library-source']);
        return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',
          text:JSON.stringify(result(context,[reading(),listening()]))}]}]});
      });
    assert.equal(injected,true);
    assert.ok(textCalls>0);
    assert.equal(speechCalls,0);
    assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(id).speech_calls,0);
    assert.equal(db.sqlite.prepare('SELECT coalesce(sum(openai_calls),0) n FROM ai_speech_calls').get().n,0);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM language_assignments WHERE job_id=?').get(id).n,0);
  });
}

for (const stage of ['immediate','immediate en-US','prepared','prepared stale','prepared scope changed','prepared level changed','prepared sheet conflict','prepared en-US','Tuesday against Friday rubric','intro plus old prompt','conflicting rubric description','wrong solution','four items','punctuation drift','incompatible shape','ten items','ordinary fallback rejected','A1','C2','unknown level','other curriculum','language protocol 2']) test(`confirmed appointment error saves at most one scheduled item (${stage})`,async t=>{
  const offscope = stage.endsWith('en-US');
  const db = setup(t, offscope ? 'en-US' : 'de-DE');
  const level = {A1:'A1', C2:'C2', 'unknown level':''}[stage] ?? 'B1';
  db.sqlite.prepare('UPDATE subjects SET level=?,curriculum=? WHERE id=?')
    .run(level,stage==='other curriculum' ? 'Deutsch für die Pflege' : 'CEFR',subject);
  const old = [];
  const priorPrompt = 'Schreibe der Zahnarztpraxis, dass du den Termin am Montag absagen musst und biete Dienstag an.';
  for (const priorDay of ['2026-03-26','2026-03-27']) {
    const lesson = appointmentStep('write',{skill}).lesson;
    lesson.items[0].prompt = priorPrompt;
    const lessonId = await insertLessonV2(db,{learnerId:learner,subjectId:subject,day:priorDay,lesson});
    db.sqlite.prepare("UPDATE learning_lessons SET language_skill='write' WHERE id=?").run(lessonId);
    seedErrorEvidence(db,{learner,subject,skill,lessonId,itemId:'i1',day:priorDay});
    old.push(lessonId);
  }
  await recomputeSkill(db,learner,skill,now);
  const targetJob = {kind:'plan',purpose:'daily',trigger:'scheduled',learner_id:learner,subject_id:subject,learning_day:day,
    language_plan:1,assignment_protocol:0,journey_version:0};
  const subjectContext = {subjectId:subject,sensitivity:'normal',slot:{eligibleForPrimary:true}};
  assert.equal(await dueErrorRevisit(db,{...targetJob,learner_id:'other-profile'},subjectContext,['write'],[]),undefined);
  assert.equal(await dueErrorRevisit(db,{...targetJob,subject_id:'other-book'},subjectContext,['write'],[]),undefined);
  assert.equal(await dueErrorRevisit(db,{...targetJob,learning_day:'2026-03-27'},subjectContext,['write'],[]),undefined);
  assert.equal(await dueErrorRevisit(db,targetJob,{...subjectContext,slot:{eligibleForPrimary:false}},['write'],[]),undefined);
  for (const [change,restore] of [
    ["status='pending'","status='graded'"],
    ["status='disputed'","status='graded'"],
    ["status='void'","status='graded'"],
    ["support='hint1'","support='none'"],
    ["attempt_no=2","attempt_no=1"],
    ["day='2026-03-26'","day='2026-03-27'"],
  ]) {
    db.sqlite.prepare('UPDATE attempts SET '+change+' WHERE lesson_id=?').run(old[1]);
    assert.equal(await dueErrorRevisit(db,targetJob,subjectContext,['write'],[]),undefined,change);
    db.sqlite.prepare('UPDATE attempts SET '+restore+' WHERE lesson_id=?').run(old[1]);
  }
  const gradeId = 'grade:'+old[1];
  const errors = db.sqlite.prepare('SELECT errors FROM grades WHERE id=?').get(gradeId).errors;
  db.sqlite.prepare("UPDATE grades SET errors=json_set(errors,'$[0].unverified',json('true')) WHERE id=?").run(gradeId);
  assert.equal(await dueErrorRevisit(db,targetJob,subjectContext,['write'],[]),undefined);
  db.sqlite.prepare('UPDATE grades SET errors=?,superseded_by=? WHERE id=?').run(errors,'grade:'+old[0],gradeId);
  assert.equal(await dueErrorRevisit(db,targetJob,subjectContext,['write'],[]),undefined);
  db.sqlite.prepare('UPDATE grades SET superseded_by=NULL WHERE id=?').run(gradeId);
  const preNight = stage.startsWith('prepared');
  const at = !preNight ? now : new Date('2026-03-28T17:00:00Z');
  const {job,lease,context} = !preNight && stage!=='language protocol 2' ? await start(db) : await (async()=>{
    if (stage==='language protocol 2') {
      await queueDaily(db,{},now);
      const job=db.sqlite.prepare('SELECT * FROM ai_jobs WHERE subject_id=? AND learning_day=?').get(subject,day);
      db.sqlite.prepare('UPDATE ai_jobs SET journey_version=1 WHERE id=?').run(job.id);
      const [lease]=await leaseJobs(db,client,{...request,capabilities:[...request.capabilities,languageJourneyCapability]},'test',now);
      assert.equal(lease?.jobId,job.id);
      return {job,lease,context:JSON.parse((await readJob(db,job.id)).context_snapshot)};
    }
    const job=await queuePreparedDaily(db,{},learner,old[1],at);
    assert.ok(job.id);
    const [lease]=await leaseJobs(db,client,request,'test',at);
    return {job,lease,context:JSON.parse((await readJob(db,job.id)).context_snapshot)};
  })();
  if (stage==='language protocol 2') {
    assert.equal(context.languagePlan.protocol,2);
    assert.equal(context.errorRevisitTarget,undefined);
    return;
  }
  if (level!=='B1' || stage==='other curriculum') {
    assert.equal(context.errorRevisitTarget,undefined);
    const ordinary = appointmentStep('write',{skill}).lesson;
    ordinary.title = 'Eine kurze Nachricht schreiben';
    ordinary.level=level;
    ordinary.estMinutes=6;
    ordinary.items=['die Abholung','die Ankunft','die Rückfahrt'].map((topic,index)=>({
      ...ordinary.items[0],id:'i'+(index+1),estMinutes:2,prompt:'Schreibe eine kurze Nachricht über '+topic+'.',
    }));
    ordinary.stages[1].itemIds=ordinary.items.map(item=>item.id);
    const saved = await applyResult(db,client,job.id,lease.leaseToken,result(context,[{type:'reader',skill:'write',lesson:ordinary}]),false,now);
    assert.equal(saved.status,200,JSON.stringify(saved));
    assert.equal(saved.outcome.errorRevisit,undefined);
    const [lessonId] = saved.outcome.subjects[0].lessonIds;
    assert.equal((await readLessonV2(db,learner,lessonId)).title,ordinary.title);
    return;
  }
  assert.equal(context.errorRevisitTarget?.label, offscope ? undefined : appointmentError);
  const writingLesson = appointmentStep('write',{skill}).lesson;
  writingLesson.items = ['i1','i2','i3'].map((id,index)=>({
    ...writingLesson.items[0],id,hints:[],estMinutes:2,activity:'apply',
    prompt:[
      'Formuliere eine höfliche Anrede für die Stadtbibliothek.',
      'Erkläre in einem kurzen Satz, dass du am Donnerstag verhindert bist.',
      'Dein Termin in der Stadtbibliothek am Donnerstag fällt aus. Bitte höflich um eine Verschiebung und schlage Freitag vor.',
    ][index],
    solution:index===2 ? 'Guten Tag, könnten wir den Termin in der Stadtbibliothek bitte auf Freitag verschieben?' : writingLesson.items[0].solution,
    rubric:[{criterion:'Bitte um Terminänderung',points:1,skill},{criterion:'Ersatztermin',points:1,skill}],
  }));
  writingLesson.sheet={
    rules:['Formuliere die Bitte höflich und nenne einen Ersatztermin.'],
    explanation:'Eine höfliche Frage mit „könnten wir“ eignet sich für eine Terminänderung.',
    examples:[{text:'Könnten wir den Termin bitte auf Montag verschieben?',correct:true}],
    mistakes:[],tips:[],checklist:[],
  };
  if(stage==='prepared sheet conflict') {
    writingLesson.sheet.checklist=['Schlage Dienstag statt Freitag vor.'];
    writingLesson.sheet.examples=[{text:'Schlage Dienstag statt Freitag vor.',correct:true}];
  }
  writingLesson.estMinutes=6;
  writingLesson.stages[1].itemIds=['i1','i2','i3'];
  const body = {...result(context,[{type:'reader',skill:'write',lesson:writingLesson}]),errorRevisit:{
    itemId:'i3',prompt:'Am Mittwoch kannst du nicht zur Chorprobe kommen. Schreibe dem Chorleiter eine höfliche Bitte um Verschiebung und biete Freitag als Ersatz an.',
    solution:'Hallo, könnten wir die Chorprobe bitte auf Freitag verschieben?',
  }};
  const baseline = writingLesson.items.at(-1);
  if (stage==='Tuesday against Friday rubric') {
    body.errorRevisit.prompt = 'Die Musikschule hat deinen Termin am Montag abgesagt. Bitte um einen Ersatztermin und schlage Dienstag vor.';
    body.errorRevisit.solution = 'Könnten wir den Termin bitte auf Dienstag verschieben?';
  }
  if (stage==='intro plus old prompt') body.errorRevisit.prompt = 'Stell dir diese Situation vor. ' + priorPrompt;
  if (stage==='conflicting rubric description') baseline.rubric[0].description = 'Muss die Stadtbibliothek ausdrücklich nennen.';
  if (stage==='wrong solution') body.errorRevisit.solution = 'Könnten wir die Chorprobe bitte auf Dienstag verschieben?';
  const acceptedAnswer = 'Hallo, könnten wir die Chorprobe bitte auf Freitag verschieben?';
  const paraphrase = 'Frag den Chorleiter, ob die Probe am Freitag stattfinden kann.';
  Object.assign(writingLesson,{title:acceptedAnswer,objective:paraphrase,why:acceptedAnswer,level:paraphrase,nextTopic:acceptedAnswer});
  writingLesson.stages[0].title=paraphrase;
  writingLesson.items[0].prompt=acceptedAnswer;
  writingLesson.items[0].hints=[paraphrase];
  writingLesson.items[0].solution=acceptedAnswer;
  writingLesson.items[0].instructions=paraphrase;
  writingLesson.items[0].rubric[0].description=acceptedAnswer;
  const extraCount = {'four items':1,'incompatible shape':2,'ten items':7,'ordinary fallback rejected':2}[stage] ?? 0;
  if (extraCount) {
    const extra = Array.from({length:extraCount},(_,index)=>'i'+(index+4));
    writingLesson.items.splice(2,0,...extra.map(id=>({...baseline,id,prompt:'Schreibe eine kurze Nachricht für die Gruppe '+id+'.'})));
    writingLesson.stages[1].itemIds=writingLesson.items.map(item=>item.id);
    writingLesson.estMinutes+=extra.length*2;
  }
  if (stage==='punctuation drift') baseline.prompt=baseline.prompt.replace(/\.$/,'!');
  if (extraCount || stage==='punctuation drift') {
    writingLesson.title=baseline.solution;
    writingLesson.items[0].hints=[baseline.solution];
    body.languagePlan.reason=baseline.solution;
  }
  const checkItem = (item, accepted) => {
    if (!accepted && !offscope) {
      assert.match(item.prompt,/zwei selbst gewählte Zeiten/);
      assert.doesNotMatch(JSON.stringify(item),/Chorprobe|Stadtbibliothek|Dienstag/);
      return;
    }
    const expected = accepted ? body.errorRevisit : baseline;
    assert.equal(item.prompt,expected.prompt);
    assert.equal(item.solution,expected.solution);
    assert.deepEqual(item.rubric.map(({criterion,points,skill})=>({criterion,points,skill})),
      baseline.rubric.map(({criterion,points,skill})=>({criterion,points,skill})));
    if (accepted) assert.ok(item.rubric.every(row=>row.description));
  };
  const checkView = async (storage,lessonId,accepted) => {
    const view=await readLessonV2(storage,learner,lessonId);
    if (!offscope) {
      assert.equal(Boolean(view.tutorLocked),accepted);
      assert.equal(Boolean(view.items.at(-1).helpLocked),accepted);
      assert.doesNotMatch(JSON.stringify(view),/Hallo, könnten wir die Chorprobe|Frag den Chorleiter|Schlage Dienstag|Stadtbibliothek/);
      if (accepted) {
        const sibling=await reveal(storage,learner,lessonId,'i1','hint1');
        assert.doesNotMatch(JSON.stringify(sibling),/Probe|Freitag/);
        await assert.rejects(reveal(storage,learner,lessonId,'i3','solution'),/sau khi/);
        await assert.rejects(openTutorTurn(storage,learner,{lessonId,itemId:'i1',question:'Hỏi về câu cuối'},false,now),/sau khi/);
        const updated=await readLessonV2(storage,learner,lessonId);
        assert.doesNotMatch(JSON.stringify(updated),/Hallo, könnten wir die Chorprobe|Frag den Chorleiter/);
        assert.equal(updated.items.at(-1).rubric,undefined);
      }
    }
    assert.deepEqual(view.items.at(-1).revealed,{hints:[],solutionSeen:false});
  };
  const before = db.sqlite.prepare('SELECT * FROM grades ORDER BY id').all();
  if(preNight){
    const prepared=await applyResult(db,client,job.id,lease.leaseToken,body,false,at);
    assert.deepEqual(prepared.outcome,{prepared:true});
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_error_revisits').get().n,0);
    const {Miniflare}=await import('miniflare');
    const workerd=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
      d1Databases:{DB:'synthetic-error-revisit'},compatibilityDate:'2026-05-15'});
    t.after(()=>workerd.dispose());
    const restored=await workerd.getD1Database('DB');
    const definitions=db.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
      ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
    await restored.batch(definitions.map(row=>restored.prepare(row.sql)));
    await restored.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner','demo@example.test','learner','active',1)").bind(learner).run();
    const snapshot=await createBackup(db,learner,at);
    await restored.batch(buildRestoreSql(snapshot).split('\n').filter(Boolean).map(sql=>restored.prepare(sql)));
    assert.deepEqual((await restored.prepare('PRAGMA foreign_key_check').all()).results,[]);
    const hash=(await readJob(restored,job.id)).prepared_result_hash;
    assert.ok(hash);
    if(stage==='prepared stale')
      await restored.prepare("UPDATE grades SET result='correct' WHERE id=?").bind('grade:'+old[0]).run();
    if(stage==='prepared scope changed')
      await restored.prepare("UPDATE subjects SET target_language='en-US' WHERE id=?").bind(subject).run();
    if(stage==='prepared level changed')
      await restored.prepare("UPDATE subjects SET level='C2' WHERE id=?").bind(subject).run();
    assert.deepEqual(await applyPreparedDaily(restored,now),{failed:0});
    const saved=await readJob(restored,job.id);
    const outcome=JSON.parse(saved.outcome);
    if (stage==='prepared scope changed' || stage==='prepared level changed') {
      assert.equal(saved.status,'queued');
      assert.equal(outcome.reason,'daily_context_changed');
      assert.equal((await restored.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').bind(job.id).first()).n,0);
      assert.equal((await restored.prepare('SELECT count(*) n FROM lesson_error_revisits').first()).n,0);
      return;
    }
    assert.equal(saved.status,'succeeded',JSON.stringify(saved));
    assert.equal(saved.result_hash,hash);
    assert.equal(outcome.errorRevisit?.status,offscope ? undefined : stage==='prepared'?'saved':'skipped');
    const claim=outcome.subjects[0].lessonIds;
    assert.equal(claim.length,1);
    const item=await restored.prepare("SELECT payload FROM lesson_items WHERE lesson_id=? AND item_id='i3'").bind(claim[0]).first();
    checkItem(JSON.parse(item.payload),stage==='prepared');
    await checkView(restored,claim[0],stage==='prepared');
    return;
  }
  const rejectFallback = stage==='ordinary fallback rejected';
  if (rejectFallback) {
    // The safe draft itself conflicts with recent history. The supplied draft
    // must not be used as a fallback for that conflict.
    const prior = appointmentStep('write',{skill}).lesson;
    prior.kind='exploration';
    prior.items[0].prompt='Begrüße eine neue Kursleiterin in einer kurzen Nachricht.';
    await insertLessonV2(db,{learnerId:learner,subjectId:subject,day:'2026-03-26',lesson:prior});
  }
  const dry = await applyResult(db,client,job.id,lease.leaseToken,body,true,now);
  if (rejectFallback) {
    assert.equal(dry.status,422,JSON.stringify(dry));
    assert.ok(dry.errors.some(issue=>issue.code==='revisit_fallback'));
  } else assert.equal(dry.status,200,JSON.stringify(dry));
  let calls = 0;
  let committed;
  let failure;
  const processed = await processJob({
    context:async()=>context, heartbeat:async()=>({}),
    state:async()=>{const saved=await readJob(db,job.id);return {status:saved.status,outcome:JSON.parse(saved.outcome??'null')};},
    async result(entry, value, dryRun) {
      const applied=await applyResult(db,client,entry.jobId,entry.leaseToken,value,dryRun,now);
      if (!dryRun) committed=value;
      return {status:applied.status,body:applied};
    },
    fail:async(_lease,reason,retryable)=>{ failure={reason,retryable}; },
  },lease,{name:'openai',async run({user,system,schema}) {
    calls++;
    assert.doesNotMatch(user,/evidenceHash/);
    if (!offscope) assert.doesNotMatch(user,/SYNTHETIC_ANSWER_DO_NOT_SEND/);
    assert.equal(Boolean(schema.properties.errorRevisit),!offscope);
    assert.equal(system.includes('Chorprobe'),!offscope);
    return {json:body,usage:body.usage};
  }});
  assert.equal(calls,1);
  if (rejectFallback) {
    assert.equal(processed.status,'failed');
    assert.equal(failure.retryable,false);
    assert.match(failure.reason,/revisit_fallback/);
    assert.equal(committed,undefined);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(job.id).n,0);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_error_revisits').get().n,0);
    assert.deepEqual(db.sqlite.prepare('SELECT * FROM grades ORDER BY id').all(),before);
    return;
  }
  assert.equal(processed.status,'succeeded',JSON.stringify(processed));
  const saved = await applyResult(db,client,job.id,lease.leaseToken,committed,false,now);
  assert.equal(saved.replayed,true);
  const receipt = saved.outcome.errorRevisit;
  const accepted = stage==='immediate';
  assert.equal(receipt?.status,offscope ? undefined : accepted ? 'saved' : 'skipped',JSON.stringify(saved));
  const delivered = db.sqlite.prepare('SELECT id FROM learning_lessons WHERE origin_job_id=?').all(job.id);
  assert.equal(delivered.length,1);
  checkItem(JSON.parse(db.sqlite.prepare("SELECT payload FROM lesson_items WHERE lesson_id=? AND item_id='i3'").get(delivered[0].id).payload),accepted);
  await checkView(db,delivered[0].id,accepted);
  if (!accepted) {
    if (!offscope) assert.equal(receipt.reason,'incompatible_or_stale');
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_error_revisits').get().n,0);
    if (extraCount || stage==='punctuation drift') {
      const lessonId=delivered[0].id;
      const {user_id,subject_id,payload}=db.sqlite.prepare('SELECT user_id,subject_id,payload FROM learning_lessons WHERE id=?').get(lessonId);
      const lesson=JSON.parse(payload);
      assert.deepEqual([user_id,subject_id,lesson.level,lesson.estMinutes],[learner,subject,'B1',writingLesson.estMinutes]);
      assert.deepEqual(lesson.items.map(item=>[item.id,item.skills,item.estMinutes]),
        writingLesson.items.map(item=>[item.id,item.skills,item.estMinutes]));
      assert.equal(new Set(lesson.items.map(item=>item.prompt)).size,writingLesson.items.length);
      assert.ok(lesson.items.every(item=>item.rubric?.length===2 && item.rubric.every(row=>row.description)));
      assert.doesNotMatch(JSON.stringify(lesson),/Stadtbibliothek|Chorprobe|Frag den Chorleiter|Freitag/);
      const sibling=await reveal(db,learner,lessonId,'i1','hint1');
      const answer=await reveal(db,learner,lessonId,'i3','solution');
      const turn=await openTutorTurn(db,learner,{lessonId,itemId:'i1',question:'Hỏi về bài viết'},false,now);
      const context=await tutorContext(db,turn.id);
      assert.ok(context);
      assert.doesNotMatch(JSON.stringify({sibling,answer,context,outcome:saved.outcome}),/Stadtbibliothek|Chorprobe/);
      assert.deepEqual(db.sqlite.prepare('SELECT * FROM grades ORDER BY id').all(),before);
    }
    return;
  }
  const {lessonId} = receipt;
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(job.id).n,1);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM lesson_items WHERE lesson_id=?").get(lessonId).n,3);
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM grades ORDER BY id').all(),before);
  const snapshot = await createBackup(db,learner,now);
  const forged = structuredClone(snapshot);
  forged.tables.lesson_error_revisits[0].learner_id='other-profile';
  assert.throws(()=>buildRestoreSql(forged),/invalid lesson error revisit/);
  const missing = structuredClone(snapshot);
  missing.tables.lesson_error_revisits=[];
  assert.throws(()=>buildRestoreSql(missing),/missing lesson error revisit/);
  db.sqlite.prepare("UPDATE lesson_items SET flag='item_void' WHERE lesson_id=? AND item_id='i3'").run(lessonId);
  assert.equal((await readLessonV2(db,learner,lessonId)).tutorLocked,undefined);
  const turn=await openTutorTurn(db,learner,{lessonId,itemId:'i1',question:'Hỏi câu đầu'},false,now);
  const available=await tutorContext(db,turn.id);
  assert.ok(available);
  assert.doesNotMatch(JSON.stringify(available),/Chorprobe/);
  db.sqlite.prepare("DELETE FROM lesson_items WHERE lesson_id=? AND item_id='i3'").run(lessonId);
  assert.equal((await readLessonV2(db,learner,lessonId)).tutorLocked,undefined);
  assert.ok(await tutorContext(db,turn.id));
  const restored = memoryDb();
  t.after(()=>restored.sqlite.close());
  restored.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner','demo@example.test','learner','active',1)").run(learner);
  restored.sqlite.exec(buildRestoreSql(snapshot));
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  const due = learning_day => dueErrorRevisit(restored,{...targetJob,learning_day},subjectContext,['write'],[]);
  assert.equal(await due('2026-04-01'),undefined,'unfinished revisit is held even after cooldown');
  restored.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-03-29T15:00:00Z' WHERE id=?").run(lessonId);
  assert.equal(await due('2026-03-30'),undefined);
  assert.equal(await due('2026-03-31'),undefined);
  assert.equal((await due('2026-04-01'))?.patternId,receipt.patternId,'completed, unanswered item consumes its original offer only');
});


test('global text issuance seals language Read and Write without promoting the Listen or Speak lanes',async t=>{
  const db = setup(t,'de-DE','0100');
  const bindings = {...readySpeaking,LEARN_ENGINE_REV2_ENABLED:'true'};
  const {job,lease,context} = await start(db,request,bindings);
  assert.equal(context.languagePlan.protocol,1);
  assert.deepEqual(context.managedEngineSubjectIds,[subject]);
  const readEntry = reading();
  const base = enginePackage(skill);
  readEntry.lesson = {...base,template:'reading',sheet:null,sections:readEntry.lesson.sections,output:readEntry.lesson.output,
    stages:[{stage:'read',itemIds:[]},{stage:'analyze',itemIds:['i1','i2','i3']}]};
  const writeEntry = {type:'reader',skill:'write',lesson:{...base,items:base.items.map(item=>({...item,prompt:'Kiểm tra rồi viết lại thông báo: '+item.prompt}))}};
  const apply = (body,dry=false)=>applyResult(db,client,job.id,lease.leaseToken,body,dry,now,undefined,undefined,[],{
    speaking:bindings,managedEngineIssuance:bindings.LEARN_ENGINE_REV2_ENABLED,
  });
  const downgraded = structuredClone(readEntry);
  delete downgraded.lesson.engineRevision;
  assert.equal((await apply(result(context,[downgraded]))).status,422);
  const saved = await processJob({
    context:async()=>context, heartbeat:async()=>{}, fail:async(_lease,reason)=>assert.fail(reason),
    state:async()=>({status:(await readJob(db,job.id)).status}),
    result:async(_lease,body,dry)=>{const response=await apply(body,dry);return {status:response.status,body:response};},
  },lease,{
    name:'synthetic',
    async run({schema}) {
      const branches = schema.properties.languagePlan.properties.assignments.items.oneOf;
      assert.deepEqual(branches.map(branch=>[branch.properties.skill.const,branch.properties.lesson?.properties.engineRevision?.const]),
        [['read',2],['write',2],['speak',undefined]]);
      const json = result(context,[readEntry,writeEntry,speaking()]);
      return {json,usage:json.usage};
    },
  });
  assert.equal(saved.status,'succeeded',JSON.stringify(saved));
  assert.deepEqual(db.sqlite.prepare(`SELECT a.skill, se.goal_metadata_hash AS seal FROM language_assignments a
    LEFT JOIN lesson_engine_seals se ON se.lesson_id=a.reader_lesson_id ORDER BY a.skill`)
    .all().map(row=>[row.skill,row.seal]),[['read',''],['speak',null],['write','']]);
});

test('language journey keeps its shared situation and legacy package under global text issuance',async t=>{
  const db = setup(t,'de-DE','0100');
  await queueDaily(db,{},now);
  db.sqlite.prepare("UPDATE ai_jobs SET journey_version=1 WHERE learning_day=? AND subject_id=? AND status='queued'").run(day,subject);
  const bindings = {...readySpeaking,LEARN_ENGINE_REV2_ENABLED:'true'};
  const {job,lease,context} = await start(db,{...request,capabilities:[...request.capabilities,'language-journey-v1']},bindings);
  assert.equal(context.languagePlan.protocol,2);
  assert.equal(context.managedEngineSubjectIds,undefined);
  const primary = appointmentStep(context.languagePlan.priority,{skill});
  if (primary.skill==='read') primary.sourceIds = [context.languagePlan.readingSources[0].id];
  const saved = await applyResult(db,client,job.id,lease.leaseToken,journeyResult(context,[primary]),false,now,undefined,undefined,[],{
    managedEngineIssuance:bindings.LEARN_ENGINE_REV2_ENABLED,
  });
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM language_journeys').get().n,1);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM lesson_engine_seals').get().n,0);
});

for (const mode of ['managed','dictation','flag-off','text-only','short without transcript authority']) {
  test(`protocol 1 Listen rollout keeps the existing lane and item choice (${mode})`,async t=>{
    const db=setup(t,'de-DE','0102');
    const on=mode==='flag-off' ? undefined : 'true';
    const {job,lease,context}=await start(db,{...request,capabilities:[...request.capabilities,'tts'],ttsVoices:openAiLanguageVoices},
      {LEARN_ENGINE_REV2_LISTEN_ENABLED:on});
    assert.equal(context.managedEngineListening?.scope,on?'language':undefined);
    assert.equal(context.languagePlan.listeningLocale,'de-DE');
    assert.equal(context.languagePlan.lanes.find(lane=>lane.skill==='listen').available,true);
    const lane=listening();
    const [closed,open,text]=lane.lesson.items;
    delete text.key;
    text.rubric=[{criterion:'Giải thích được ý',points:1,description:'Nêu một chi tiết đúng ngữ cảnh.'},
      {criterion:'Diễn đạt rõ',points:1,description:'Dùng câu đầy đủ để trả lời.'}];
    for (const criterion of open.rubric) criterion.description='Đối chiếu ý trong lời thoại với câu trả lời.';
    if (mode==='short without transcript authority') open.input='short';
    if (mode==='dictation') {
      closed.input='short';
      delete closed.choices;
      closed.key={type:'dictation',text:closed.audio.lines[0].text,ignore:['case']};
    }
    await seedCachedVoices(db,job,context,lane);
    const body=result(context,mode==='text-only'?[reading()]:[lane]);
    const original=new Uint8Array(512).fill(11);
    const digest=createHash('sha256').update(original).digest('hex');
    let destination=original;
    const bucket={head:async()=>({size:512}),get:async key=>({
      key,size:512,arrayBuffer:async()=>destination.buffer,
    })};
    const apply=(flag=on)=>applyResult(db,client,job.id,lease.leaseToken,body,false,now,undefined,bucket,[],{managedListeningIssuance:flag});
    if (on) await assert.rejects(apply('false'),DailyContextChanged);
    if (mode==='managed') {
      const probe=()=>applyResult(db,client,job.id,lease.leaseToken,body,true,now,undefined,bucket,[],{
        managedListeningIssuance:'true',
      });
      assert.equal((await probe()).status,422,'same size without trusted digest');
      db.sqlite.prepare('INSERT INTO audio_asset_digests SELECT hash,? FROM audio_assets').run(digest);
      destination=Uint8Array.from(original);
      destination[0]^=1;
      assert.equal((await probe()).status,422,'same-size byte tampering in destination');
      destination=original;
      assert.equal((await probe()).status,200);
    }
    const saved=await apply();
    assert.equal(saved.status,200,JSON.stringify(saved));
    const lesson=db.sqlite.prepare('SELECT id,payload,language_skill FROM learning_lessons WHERE origin_job_id=?').get(job.id);
    assert.equal(lesson.language_skill,mode==='text-only'?'read':'listen');
    assert.equal(JSON.parse(lesson.payload).listeningRevision,mode==='managed'?1:undefined);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals').get().n,Number(mode==='managed'));
    if (mode==='managed') {
      assert.deepEqual(await apply('false'),{...saved,replayed:true});
      const backup=await createBackup(db,learner,now);
      const restored=memoryDb({through:'0102'});
      t.after(()=>restored.sqlite.close());
      const proof={readListeningAudio:()=>original};
      assert.throws(()=>buildRestoreSql(backup),/matching verified audio objects/);
      assert.throws(()=>buildRestoreSql(backup,{readListeningAudio:()=>new Uint8Array(512)}),/matching verified audio objects/);
      restored.sqlite.exec(buildRestoreSql(backup,proof));
      assert.deepEqual(await readLessonV2(restored,learner,lesson.id),await readLessonV2(db,learner,lesson.id));
      for (const change of ['swap','script']) {
        const tampered=structuredClone(backup);
        const row=tampered.tables.lesson_items.find(row=>row.lesson_id===lesson.id && row.stimulus==='audio');
        const issued=tampered.tables.learning_lessons.find(row=>row.id===lesson.id);
        const payload=JSON.parse(issued.payload), projection=JSON.parse(row.payload);
        if (change==='swap') [row.audio_hash_f,row.audio_hash_m]=[row.audio_hash_m,row.audio_hash_f];
        for (const audio of [payload.items.find(item=>item.id===row.item_id).audio,projection.audio]) {
          if (change==='swap') [audio.hashF,audio.hashM]=[audio.hashM,audio.hashF];
          else audio.lines[0].text='Verändertes Beispiel.';
        }
        issued.payload=JSON.stringify(payload);
        row.payload=JSON.stringify(projection);
        assert.throws(()=>buildRestoreSql(tampered,proof),/invalid sealed listening audio/,change);
      }
    }
    if (mode==='dictation') {
      const submission=await submitLesson(db,learner,lesson.id,{clientSubmissionId:'dictation-fixture',
        draftRevision:0,answers:{i1:{answer:closed.key.text}}},now);
      assert.equal(submission.attempts[0].result,'correct');
      assert.equal(db.sqlite.prepare('SELECT engine_revision FROM submissions WHERE id=?').get(submission.id).engine_revision,1);
    }
  });
}


// Point at a clean archive of 6056fb38 to exercise the exact prior writer on the same local DB.
const previousLearnTree = process.env.LEARN_CUTOVER_OLD_TREE;
test('two-version listening handoff drains the old lease before issuance and replays on standby',
  {skip:!previousLearnTree}, async t=>{
    const oldImport = file => import(pathToFileURL(resolve(previousLearnTree,file)).href);
    const oldLease = await oldImport('lib/ai-jobs/lease.ts');
    const oldWriter = await oldImport('lib/ai-jobs/result.ts');
    const db = setup(t,'de-DE','0101');
    const capabilities = {...request,capabilities:[...request.capabilities,'tts'],ttsVoices:openAiLanguageVoices};
    await queueDaily(db,{},now);
    const [prior] = await oldLease.leaseJobs(db,client,capabilities,'test',now,{});
    const oldJob = await readJob(db,prior.jobId);
    const oldBasis = JSON.parse(oldJob.context_snapshot);
    assert.equal(oldBasis.managedEngineListening,undefined);
    let priorRoute = oldWriter.applyResult;
    const lane = listening();
    delete lane.lesson.items[2].key;
    lane.lesson.items[2].rubric=[
      {criterion:'Chi tiết',points:1,description:'Nêu một chi tiết đúng ngữ cảnh.'},
      {criterion:'Diễn đạt',points:1,description:'Viết thành câu đầy đủ.'},
    ];
    for (const criterion of lane.lesson.items[1].rubric) criterion.description='Đối chiếu lời thoại.';
    await seedCachedVoices(db,oldJob,oldBasis,lane);
    const bytes=new Uint8Array(512).fill(7);
    const bucket={head:async()=>({size:512}),get:async key=>({key,size:512,arrayBuffer:async()=>bytes.buffer})};
    const oldBody=result(oldBasis,[lane]);
    assert.equal((await priorRoute(db,client,oldJob.id,prior.leaseToken,oldBody,true,now,undefined,bucket)).status,200);

    // Remove the local old route and prove the in-flight lease has been fenced before staging would issue.
    priorRoute = null;
    db.sqlite.exec(readFileSync(new URL('../drizzle/0102_audio_content_receipts.sql',import.meta.url),'utf8'));
    db.sqlite.prepare('INSERT INTO audio_asset_digests SELECT hash,? FROM audio_assets')
      .run(createHash('sha256').update(bytes).digest('hex'));
    assert.equal(priorRoute,null);
    const after=new Date(Date.parse(oldJob.lease_expires_at)+1000);
    db.setSqlClock(after);
    await leaseJobs(db,client,{...capabilities,max:0},'test',after,{});
    assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE status='leased' OR apply_token IS NOT NULL").get().n,0);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans').get().n,0);

    const [current]=await leaseJobs(db,client,capabilities,'test',after,{LEARN_ENGINE_REV2_LISTEN_ENABLED:'true'});
    assert.equal(current.jobId,oldJob.id);
    assert.notEqual(current.leaseToken,prior.leaseToken);
    await assert.rejects(oldWriter.applyResult(db,client,oldJob.id,prior.leaseToken,oldBody,false,after,undefined,bucket),{status:401});
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals').get().n,0);
    const basis=JSON.parse((await readJob(db,current.jobId)).context_snapshot);
    assert.equal(basis.managedEngineListening.scope,'language');
    const apply=flag=>applyResult(db,client,current.jobId,current.leaseToken,result(basis,[lane]),false,after,undefined,bucket,[],{
      managedListeningIssuance:flag,
    });
    await assert.rejects(apply(undefined),DailyContextChanged);
    const saved=await apply('true');
    assert.equal(saved.status,200,JSON.stringify(saved));
    assert.deepEqual(await apply(undefined),{...saved,replayed:true});
    const lesson=await readLessonV2(db,learner,saved.outcome.languagePlan.lanes.find(lane=>lane.skill==='listen').readerLessonId);
    const answered=await submitLesson(db,learner,lesson.id,{clientSubmissionId:crypto.randomUUID(),draftRevision:0,
      answers:{i1:{answer:JSON.stringify(lane.lesson.items[0].key.correct)}}},after);
    assert.equal(answered.attempts[0].result,'correct');
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals').get().n,1);
  });

const cnt = (db, table) => db.sqlite.prepare('SELECT count(*) n FROM ' + table).get().n;
function longDailyFixture(db, ordinaryResult) {
  const objects = new Map();
  const bucket = {
    async head(k) {
      return objects.get(k) ?? null;
    },
    async get(k) {
      const o = objects.get(k);
      return (
        o && {
          ...o,
          arrayBuffer: async () => o.bytes.slice(0),
          text: async () => new TextDecoder().decode(o.bytes),
          body: new Response(o.bytes).body,
        }
      );
    },
    async put(k, b, o) {
      assert.equal(o.onlyIf.etagDoesNotMatch, '*');
      if (objects.has(k)) return null;
      const bytes = typeof b === 'string' ? new TextEncoder().encode(b).buffer : b.slice(0);
      const r = {
        key: k,
        version: crypto.randomUUID(),
        bytes,
        size: bytes.byteLength,
        customMetadata: o.customMetadata,
      };
      objects.set(k, r);
      return r;
    },
  };
  const env = {
    DB: db,
    OPENAI_ENABLED: 'true',
    OPENAI_API_KEY: 'x',
    OPENAI_REALTIME_TTS_SUBJECT_IDS: subject,
    UPLOADS: bucket,
  };
  db.sqlite.prepare("UPDATE subjects SET limits=json_set(limits,'$.maxDifficulty',4) WHERE id=?").run(subject);
  const entry = listening();
  const [a, b] = entry.lesson.items;
  a.difficulty = 4;
  a.audio.rate = 1;
  b.difficulty = 3;
  b.audio.rate = 0.9;
  const seg = 'Der Ersatzbus fährt heute um neun Uhr hinter der Apotheke ab und hält direkt vor der Bibliothek. ';
  a.audio.lines = [
    { speaker: 'a', text: ('Guten Tag. ' + seg.repeat(4)).trim() },
    { speaker: 'b', text: ('Vielen Dank. ' + seg.repeat(4)).trim() },
  ];
  b.audio.lines = b.audio.lines.slice(0, 2);
  const ctl = { turns: 0, calls: 0, acks: 0 };
  const fetcher = async (url) => {
    if (url.endsWith('/responses')) {
      ctl.calls++;
      const j = db.sqlite
        .prepare("SELECT context_snapshot c FROM ai_jobs WHERE status='leased' AND context_snapshot IS NOT NULL")
        .get();
      return Response.json({
        ...solReceipt,
        output: [
          {
            type: 'message',
            content: [{ type: 'output_text', text: JSON.stringify(ordinaryResult ? ordinaryResult(JSON.parse(j.c),entry.lesson) : result(JSON.parse(j.c), [reading(), entry])) }],
          },
        ],
      });
    }
    ctl.turns++;
    const L = new Map();
    const emit = (v) => queueMicrotask(() => L.get('message')?.({ data: JSON.stringify(v) }));
    let voice;
    return {
      status: 101,
      webSocket: {
        addEventListener: (k, f) => L.set(k, f),
        removeEventListener: (k) => L.delete(k),
        accept: () => emit({ type: 'session.created' }),
        close() {},
        send(d) {
          const e = JSON.parse(d);
          if (e.type === 'session.update') return emit({ type: 'session.updated', session: e.session });
          voice = e.response.audio.output.voice;
          const s = { response_id: 'r', item_id: 'i', output_index: 0, content_index: 0 };
          const text = e.response.input[0].content[0].text;
          emit({ type: 'response.created', response: { id: 'r' } });
          const total = Math.round(text.length * 0.06);
          for (let i = 0; i < total; i++)
            emit({
              type: 'response.output_audio.delta',
              delta: Buffer.alloc(48000, voice === 'marin' ? 2 : 4).toString('base64'),
              ...s,
            });
          emit({ type: 'response.output_audio.done', ...s });
          emit({ type: 'response.output_audio_transcript.done', transcript: text, ...s });
          emit({ type: 'response.done', response: { id: 'r', status: 'completed' } });
        },
      },
    };
  };
  const run = (consume, id) =>
    consume(
      {
        messages: [
          {
            body: { jobId: id },
            ack: () => ctl.acks++,
            retry: () => {
              ctl.retry = 1;
            },
          },
        ],
      },
      env,
      () => 'synthetic',
      fetcher,
    );
  return { env, objects, ctl, run, fetcher };
}
if (measuredListeningAuthoring)
  for (const managed of [false, true])
    for (const fault of ['none', 'missing', 'swapped', 'replaced', 'late'])
      test(`daily prepared managed ${managed} fault ${fault}`, async (t) => {
        const db = setup(t, 'de-DE', '0108');
        const before = new Date('2026-03-28T17:00:00Z');
        t.mock.timers.enable({ apis: ['Date'], now: before });
        db.setSqlClock(before);
        const previous = await insertLessonV2(db, {
          learnerId: learner,
          subjectId: subject,
          day: yesterday,
          lesson: lessonPackage(germanLesson),
        });
        db.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-03-28T15:00:00Z' WHERE id=?").run(previous);
        db.sqlite
          .prepare(
            `INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-submit',?,?,'whole-lesson','prior-submit','hash','graded','2026-03-28T15:00:00Z')`,
          )
          .run(learner, previous);
        const w = longDailyFixture(db);
        if (managed) w.env.LEARN_ENGINE_REV2_LISTEN_ENABLED = 'true';
        const job = await queuePreparedDaily(db, w.env, learner, previous, before);
        await w.run(consumeOpenAi, job.id);
        let j = await readJob(db, job.id);
        assert.equal(j.status, 'prepared');
        assert.equal(cnt(db, 'listening_original_voices'), 2);
        t.mock.timers.setTime(now.getTime());
        db.setSqlClock(now);
        const opt = {
          goalListen: w.env,
          managedEngineIssuance: w.env.LEARN_ENGINE_REV2_ENABLED,
          managedListeningIssuance: w.env.LEARN_ENGINE_REV2_LISTEN_ENABLED,
        };
        const args = [db, now, undefined, w.env.UPLOADS, [subject], w.env, opt];
        if (process.env.LH_TEST_LISTENING_ROLLBACK) {
          const file = process.env.LH_TEST_LISTENING_ROLLBACK;
          assert.equal(
            createHash('sha256').update(readFileSync(file)).digest('hex'),
            process.env.LH_TEST_LISTENING_ROLLBACK_SHA256,
          );
          const rollback = await import(pathToFileURL(file).href);
          if (rollback.applyPreparedDaily) await rollback.applyPreparedDaily(...args);
          assert.equal((await readJob(db, job.id)).status, 'prepared');
        }
        const v = db.sqlite.prepare('SELECT * FROM listening_original_voices').get();
        if (fault === 'missing') w.objects.delete(v.object_key);
        if (fault === 'swapped') w.objects.get(v.object_key).version = 'swap';
        if (fault === 'late') {
          const batch = db.batch;
          db.batch = async (statements) => {
            if (statements[0].sql.includes('UPDATE ai_jobs SET apply_token=?'))
              db.sqlite.exec("DELETE FROM listening_original_voices WHERE voice_role='m'");
            return batch(statements);
          };
        }
        if (fault === 'replaced') {
          w.objects.get(v.object_key).version = 'different';
          db.sqlite.prepare('DELETE FROM listening_original_voices WHERE hash=?').run(v.hash);
          db.sqlite
            .prepare('INSERT INTO listening_original_voices VALUES(?,?,?,?,?,?,?)')
            .run(v.hash, v.object_key, 'different', v.byte_sha256, v.bytes, v.voice_role, v.scope);
        }
        assert.deepEqual(await applyPreparedDaily(...args), { failed: 0 });
        j = await readJob(db, job.id);
        assert.equal(j.status, fault === 'none' ? 'succeeded' : 'queued');
        assert.equal(cnt(db, 'prepared_daily_plans'), 0);
        assert.equal(cnt(db, 'language_assignments'), fault === 'none' ? 2 : 0);
        assert.equal(w.ctl.calls, 1);
      });

// Ordinary CEFR notebook (not a language-plan notebook), prepared overnight.
async function prepOrdinary(t, { long, managed, worker }) {
  const db = memoryDb({ through: '0108' });
  t.after(() => db.sqlite.close());
  const before = new Date('2026-03-28T17:00:00Z');
  const s = await seedListeningRequest(db, { at: new Date() });
  db.sqlite.exec("UPDATE subjects SET created_at='2026-03-01T00:00:00.000Z',updated_at='2026-03-01T00:00:00.000Z'");
  t.mock.timers.enable({ apis: ['Date'], now: before });
  db.setSqlClock(before);
  const sub = s.subject.id,
    who = s.learner;
  db.sqlite.prepare("UPDATE learner_requests SET status='done'").run();
  db.sqlite.prepare('DELETE FROM learner_requests').run();
  db.sqlite.prepare('DELETE FROM ai_jobs').run();
  db.sqlite.prepare("UPDATE subjects SET limits=json_set(limits,'$.maxDifficulty',4) WHERE id=?").run(sub);
  db.sqlite.prepare('UPDATE roadmap_steps SET band=3,listening=1 WHERE subject_id=?').run(sub);
  db.sqlite
    .prepare(
      "INSERT OR IGNORE INTO learner_settings(user_id,role,updated,daily_target_minutes) VALUES(?,'adult','t',45)",
    )
    .run(who);
  const base = JSON.parse(JSON.stringify(lessonPackage(germanLesson)).replaceAll(skill, 'sk_listeningtime'));
  const prev = await insertLessonV2(db, { learnerId: who, subjectId: sub, day: yesterday, lesson: base });
  db.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-03-28T15:00:00Z' WHERE id=?").run(prev);
  db.sqlite
    .prepare(
      "INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at) VALUES('ps',?,?,'whole-lesson','ps','h','graded','2026-03-28T15:00:00Z')",
    )
    .run(who, prev);

  const sample = JSON.parse(
    readFileSync(new URL('./fixtures/qwen/l4-listening-sample.json', import.meta.url)),
  ).listeningSample;
  const w = longDailyFixture(db, (c, template) => {
    const lesson = JSON.parse(JSON.stringify(template).replaceAll(skill, 'sk_listeningtime'));
    const [a, b] = lesson.items;
    if (!long || w.ctl.calls > 1) for (const line of a.audio.lines) line.text = line.text.slice(0, 100);
    lesson.kind = c.adaptive.mode === 'learn' ? 'new' : 'review';
    if (lesson.kind !== 'new') {
      lesson.sheet = null;
      lesson.stages = lesson.stages.filter((z) => z.stage !== 'sheet');
    }
    lesson.gradingMode = 'whole-lesson';
    lesson.estMinutes = 45;
    const tail = lesson.items[2] ?? structuredClone(b);
    delete tail.audio;
    delete tail.key;
    delete tail.choices;
    tail.input = 'short';
    tail.difficulty = 2;
    tail.rubric = [
      { criterion: 'Dùng um với giờ', points: 1, description: 'Có um trước giờ.' },
      { criterion: 'Giữ đúng giờ', points: 1, description: 'Giữ giờ trong đề.' },
    ];
    const hours = [
      'eins',
      'zwei',
      'drei',
      'vier',
      'fünf',
      'sechs',
      'sieben',
      'acht',
      'zehn',
      'elf',
      'zwölf',
      'halb drei',
      'halb vier',
    ];
    const verbs = [
      'Wir treffen uns',
      'Der Kurs beginnt',
      'Das Museum öffnet',
      'Mein Arzttermin ist',
      'Die Bibliothek schließt',
      'Unser Zug fährt',
      'Das Konzert endet',
      'Die Besprechung startet',
      'Der Markt öffnet',
      'Mein Flug landet',
      'Das Restaurant schließt',
      'Die Führung beginnt',
      'Der Film startet',
    ];
    lesson.items = [
      a,
      b,
      ...hours.map((h, i) => ({
        ...structuredClone(tail),
        prompt: `Viết câu tiếng Đức hoàn chỉnh số ${i + 1}: ${verbs[i]} (${h} Uhr).`,
        solution: `${verbs[i]} um ${h} Uhr.`,
      })),
    ];
    for (const z of [a, b]) {
      delete z.key;
      delete z.choices;
      z.input = 'short';
      z.rubric = structuredClone(tail.rubric);
      z.solution ??= 'Um neun Uhr.';
    }
    if (!c.tts) for (const [i,z] of [a,b].entries()) {
      delete z.audio;
      z.activity=tail.activity;
      z.prompt='Viết câu tiếng Đức về giờ mở cửa '+(i+1)+' (9 Uhr).';
      z.solution='Wir öffnen um neun Uhr.';
    }
    lesson.items.forEach((z, i) => {
      z.id = 'i' + (i + 1);
      z.estMinutes = 3;
    });
    const last = lesson.stages.filter((z) => z.itemIds?.length);
    last[0].itemIds = ['i1', 'i2'];
    if (last[1]) last[1].itemIds = lesson.items.slice(2).map((z) => z.id);
    else last[0].itemIds = lesson.items.map((z) => z.id);
    lesson.stages = lesson.stages.filter((z) => z.stage === 'sheet' || z === last[0] || z === last[1]);
    const r = structuredClone(sample);
    r.contextHash = c.contextHash;
    r.explorations = [];
    const q = r.subjects[0];
    Object.assign(q, {
      subjectId: sub,
      expectedRevision: c.subjects[0].revision,
      expectedOpenPrimaryLessonId: c.subjects[0].slot.openPrimaryLessonId,
      action: 'assign',
      primaryLesson: lesson,
      reason: c.adaptive.reason,
    });
    delete q.roadmapChanges;
    r.subjects = [q];
    return r;
  });
  delete w.env.OPENAI_REALTIME_TTS_SUBJECT_IDS;
  if (managed) w.env.LEARN_ENGINE_REV2_LISTEN_ENABLED = 'true';
  const job = await queuePreparedDaily(db, w.env, who, prev, before);
  if (worker) {
    const original = global.fetch;
    global.fetch = w.fetcher;
    t.after(() => { global.fetch = original; });
  }
  const run = (id) => w.run(worker ? worker.queue.bind(worker) : consumeOpenAi, id);
  await run(job.id);
  const saved = await readJob(db, job.id);
  assert.equal(saved.status, 'prepared');
  assert.equal(saved.language_plan, 0);
  assert.equal(w.ctl.calls, 1);
  t.mock.timers.setTime(now.getTime());
  db.setSqlClock(now);
  return {
    db,
    w,
    id: job.id,
    run,
    args: [
      db,
      now,
      undefined,
      w.env.UPLOADS,
      [sub],
      w.env,
      { managedListeningIssuance: w.env.LEARN_ENGINE_REV2_LISTEN_ENABLED },
    ],
  };
}
for (const long of measuredListeningAuthoring ? [false, true] : [false])
  for (const managed of [false, true])
    for (const fault of long
      ? ['missing', 'version', 'receipt', 'replaced', 'late', 'head', 'transient', 'authority', 'binding', 'lost', 'lost-invalid', 'none']
      : ['missing', 'none'])
      test(`ordinary German prepared recovery long=${long} managed=${managed} ${fault}`, async (t) => {
        const { db, w, id, run, args } = await prepOrdinary(t, { long, managed });
        const v = db.sqlite.prepare('SELECT * FROM listening_original_voices').get();
        const key = long
          ? v.object_key
          : db.sqlite.prepare('SELECT r2_key k FROM audio_assets ORDER BY duration_ms DESC').get().k;
        const primary = () =>
          db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE assigned_date=? AND slot='primary'").get(day)
            .n;
        const tick = async () => {
          await applyPreparedDaily(...args);
          await recoverFailedPreparedDaily(db, w.env, now);
        };
        if (fault === 'missing' || fault === 'lost-invalid') w.objects.delete(key);
        if (long && fault === 'missing' && process.env.LH_TEST_LISTENING_ROLLBACK) {
          const file = process.env.LH_TEST_LISTENING_ROLLBACK;
          assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),
            process.env.LH_TEST_LISTENING_ROLLBACK_SHA256);
          const rollback = await import(pathToFileURL(file).href);
          await rollback.applyPreparedDaily(...args);
          await recoverFailedPreparedDaily(db, w.env, now);
          assert.equal((await readJob(db, id)).status, 'prepared');
          assert.equal(cnt(db, 'ai_jobs'), 1);
        }
        if (fault === 'binding') {
          args[3] = undefined;
          await tick();
          assert.equal((await readJob(db, id)).status, 'prepared');
          assert.equal(cnt(db, 'ai_jobs'), 1);
          args[3] = w.env.UPLOADS;
        }
        if (fault === 'lost-invalid') {
          const batch = db.batch;
          db.batch = async stmts => {
            if (!stmts[0].sql.includes('prepared_invalid')) return batch(stmts);
            db.batch = batch;
            await batch(stmts);
            throw Error('lost invalidation response');
          };
        }
        if (fault === 'version' || fault === 'replaced') w.objects.get(key).version = 'different';
        if (fault === 'receipt' || fault === 'replaced')
          db.sqlite.prepare('DELETE FROM listening_original_voices WHERE hash=?').run(v.hash);
        if (fault === 'replaced')
          db.sqlite
            .prepare('INSERT INTO listening_original_voices VALUES(?,?,?,?,?,?,?)')
            .run(v.hash, key, 'different', v.byte_sha256, v.bytes, v.voice_role, v.scope);
        if (fault === 'head' || fault === 'transient' || fault === 'authority') {
          const bucket = w.env.UPLOADS;
          const method = fault === 'head' ? 'head' : 'get';
          const original = bucket[method];
          bucket[method] = async (k) => {
            if (k !== key) return original(k);
            if (fault === 'transient') throw Error('temporary storage outage');
            if (fault === 'authority') db.sqlite.exec("UPDATE subjects SET sensitivity='clinical'");
            return null;
          };
          if (fault !== 'head') {
            await tick();
            assert.equal((await readJob(db, id)).status, 'prepared');
            assert.equal(cnt(db, 'ai_jobs'), 1);
            assert.equal(primary(), 0);
            bucket[method] = original;
            if (fault === 'authority') {
              assert.equal(db.sqlite.prepare("SELECT sensitivity FROM subjects").get().sensitivity, 'clinical');
              db.sqlite.exec("UPDATE subjects SET sensitivity='normal'");
            }
          }
        }
        if (fault === 'late' || fault === 'lost') {
          const batch = db.batch;
          db.batch = async (stmts) => {
            if (!stmts[0].sql.includes('UPDATE ai_jobs SET apply_token=?')) return batch(stmts);
            db.batch = batch;
            if (fault === 'late') db.sqlite.exec("DELETE FROM listening_original_voices WHERE voice_role='m'");
            const saved = await batch(stmts);
            if (fault === 'lost') throw Error('uncertain D1 response');
            return saved;
          };
        }
        const turns = w.ctl.turns;
        await tick();
        await tick();
        await run(id);
        assert.equal(w.ctl.calls, 1);
        assert.equal(w.ctl.turns, turns);
        const job = await readJob(db, id);
        if (['none', 'transient', 'authority', 'binding', 'lost'].includes(fault)) {
          assert.equal(job.status, 'succeeded');
          assert.equal(cnt(db, 'ai_jobs'), 1);
        } else {
          assert.equal(job.status, 'failed');
          assert.equal(JSON.parse(job.outcome).reason, 'prepared_invalid');
          assert.equal(primary(), 0);
          assert.equal(cnt(db, 'ai_jobs'), 2);
          const retry = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE status='queued'").get().id;
          await run(retry);
          const replacementTurns = w.ctl.turns;
          await tick();
          await run(retry);
          assert.equal(w.ctl.turns, replacementTurns);
          assert.equal((await readJob(db, retry)).status, 'succeeded');
          assert.equal(w.ctl.calls, 2);
          assert.equal(cnt(db, 'ai_jobs'), 2);
        }
        assert.equal(primary(), 1);
        assert.equal(cnt(db, 'prepared_daily_plans'), 0);
      });

if (measuredListeningAuthoring) for (const delayedEnable of [false,true])
  test('ordinary German long preparation recovers without speech, delayed enable='+delayedEnable, async t=>{
    const {db,w,id,run,args}=await prepOrdinary(t,{long:true,managed:false});
    const turns=w.ctl.turns;
    const [subjectId]=args[4];
    args[4]=[];
    await applyPreparedDaily(...args);
    assert.equal((await readJob(db,id)).status,'prepared');
    args[6].textRecoveryReady=true;
    await applyPreparedDaily(...args);
    assert.equal((await readJob(db,id)).status,'prepared');
    db.sqlite.prepare("INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at) VALUES(?,1,0,'demo','t')").run(subjectId);
    await applyPreparedDaily(...args);
    assert.equal(JSON.parse((await readJob(db,id)).outcome).textOnly,1);
    await recoverFailedPreparedDaily(db,w.env,now);
    if(delayedEnable) db.sqlite.prepare('UPDATE ai_subject_controls SET tts_enabled=1 WHERE subject_id=?').run(subjectId);
    const child=db.sqlite.prepare("SELECT id FROM ai_jobs WHERE dedupe_key LIKE '%:r1'").get();
    await run(child.id);
    await run(child.id);
    await recoverFailedPreparedDaily(db,w.env,now);
    const saved=await readJob(db,child.id);
    assert.equal(saved.status,'succeeded',saved.error);
    assert.equal(JSON.parse(saved.context_snapshot).tts,undefined);
    assert.equal(w.ctl.turns,turns);
    assert.equal(w.ctl.calls,2);
    assert.equal(cnt(db,'ai_jobs'),2);
    assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE assigned_date=? AND slot='primary'").get(day).n,1);
  });

// Exercise both real entry points. A capped build can consume a replacement
// after a forward writer has rejected its long preparation.
async function listeningWorker(forward) {
  const { build } = await import('esbuild');
  const { createRequire } = await import('node:module');
  const bundle = await build({
    entryPoints: ['build/worker.ts'], bundle: true, write: false, platform: 'node', format: 'cjs',
    loader: { '.md': 'text' }, define: { 'import.meta.url': JSON.stringify(new URL('../lib/ai/job.mjs', import.meta.url).href) },
    plugins: [{ name: 'offline-worker', setup(b) {
      b.onResolve({ filter: /^(vinext|\.\/(speaking-call|direct-mcp-worker))/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default {}; export class SpeakingCallRoom {}' }));
      if (forward) b.onLoad({ filter: /listening-authoring\.ts$/ }, a => ({
        contents: readFileSync(a.path, 'utf8').replace('measuredListeningAuthoring = false', 'measuredListeningAuthoring = true'),
        loader: 'ts',
      }));
    } }],
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
  return mod.exports.default;
}

let workers;
for (const mode of ['valid','invalid','knowledge','exhausted','unknown','unlinked','old','wrong','spent','changed','stale','key','short','managed'])
  test('stale speech recovery '+mode, async t => {
    workers ??= Promise.all([listeningWorker(true), listeningWorker(false)]);
    const [writer, consumer] = await workers;
    const {db,w,id,args} = await prepOrdinary(t,{long:mode!=='short',managed:mode==='managed',worker:writer});
    const {env,ctl} = w;
    const turns = ctl.turns;
    const tick = async (worker,min) => {
      const scheduledTime = Date.parse('2026-03-28T23:00Z') + min*60000;
      t.mock.timers.setTime(scheduledTime);
      db.setSqlClock(new Date(scheduledTime));
      const pending = [];
      worker.scheduled({scheduledTime,cron:min?'*/5 * * * *':'0 * * * *'},env,{waitUntil:p=>pending.push(p)});
      await Promise.all(pending);
    };
    const primary = () => db.sqlite.prepare("SELECT origin_job_id FROM learning_lessons WHERE assigned_date=? AND slot='primary'").all(day);
    if (mode==='key') delete env.OPENAI_API_KEY;
    else db.sqlite.prepare("INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at) VALUES(?,1,0,'demo','t')").run(args[4][0]);
    if (mode==='knowledge') db.sqlite.exec("UPDATE subjects SET learning_purpose='knowledge'");
    db.sqlite.exec('UPDATE subjects SET revision=revision+1');
    if (mode==='unknown' || mode==='exhausted') db.sqlite.prepare('UPDATE ai_jobs SET openai_calls=?').run(mode==='unknown'?0:2);
    if (!measuredListeningAuthoring && mode==='valid') {
      await tick(consumer,0);
      assert.equal((await readJob(db,id)).status,'prepared');
    }
    await tick(writer,0);
    await Promise.all([tick(writer,5),tick(consumer,5)]);
    const parent = await readJob(db,id);
    assert.equal(parent.status,'failed');
    assert.deepEqual(primary(),[]);
    const outcome = JSON.parse(parent.outcome);
    assert.equal(outcome.reason,'daily_context_changed');
    if (['managed','short','key'].includes(mode)) {
      assert.notEqual(outcome.textOnly,1);
      return;
    }
    assert.equal(outcome.textOnly,1);
    if (['exhausted','unknown'].includes(mode)) {
      assert.equal(cnt(db,'ai_jobs'),1);
      return;
    }
    const child = db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id<>?').get(id);
    assert.equal(child.ref_id,'daily-r1:'+id);
    assert.equal(child.dedupe_key,parent.dedupe_key+':r1');
    db.sqlite.exec('UPDATE ai_subject_controls SET tts_enabled=1');
    if (mode==='old') db.sqlite.prepare("UPDATE ai_jobs SET outcome=json_remove(outcome,'$.textOnly') WHERE id=?").run(id);
    if (['old','unlinked','wrong'].includes(mode))
      db.sqlite.prepare('UPDATE ai_jobs SET ref_id=? WHERE id=?').run(mode==='wrong'?'daily-r1:job_wrong':null,child.id);
    if (mode==='spent') db.sqlite.prepare('UPDATE ai_jobs SET openai_calls=2 WHERE id=?').run(id);
    const invalid = ['invalid','knowledge'].includes(mode);
    if (mode==='changed') db.sqlite.prepare("UPDATE ai_jobs SET dedupe_key=dedupe_key||'-changed' WHERE id=?").run(id);
    if (mode==='stale') global.fetch = async url => {
      const response = await w.fetcher(url);
      db.sqlite.exec('UPDATE subjects SET revision=revision+1');
      return response;
    };
    if (invalid) global.fetch = async url => {
      const response = await w.fetcher(url);
      if (ctl.calls!==2 || !url.endsWith('/responses')) return response;
      const body = await response.json();
      body.output[0].content[0].text = '{}';
      return Response.json(body);
    };
    const deliver = worker => worker.queue({messages:[{body:{jobId:child.id},ack(){},retry(){}}]},env);
    await deliver(consumer);
    await deliver(writer);
    await tick(consumer,10);
    assert.equal(cnt(db,'ai_jobs'),2);
    const expectedCalls = invalid || mode==='valid' || mode==='stale' ? 2 : 1;
    assert.equal(ctl.calls,expectedCalls);
    assert.equal((await readJob(db,child.id)).openai_calls,expectedCalls-1);
    assert.equal(ctl.turns,turns);
    assert.deepEqual(primary().map(row=>row.origin_job_id),mode==='valid'?[child.id]:[]);
  });
