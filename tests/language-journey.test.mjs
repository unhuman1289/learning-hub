import { berlinDay } from '../lib/daily-policy.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { memoryDb } from './d1-adapter.mjs';
import { appointmentStep,journeyBook,journeyResult,scenario,skillId } from './fixtures/language-journey.mjs';
import { enqueue,queueDaily } from '../lib/ai-jobs/queue.ts';
import { leaseJobs,readJob } from '../lib/ai-jobs/lease.ts';
import { applyResult } from '../lib/ai-jobs/result.ts';
import { readLanguageCoverage } from '../lib/ai-jobs/language-coverage.ts';
import { collectAlerts } from '../lib/alerts.ts';
import { beginDailyCron,finishDailyCron,reconcileDailyCron } from '../lib/ai-jobs/daily-journal.ts';
import { readLanguageDayPlan } from '../lib/ai-jobs/language-receipt.ts';
import { requestLanguagePlan } from '../lib/ai-jobs/request-language-plan.ts';
import { todayFor } from '../lib/today.ts';
import { readJourney,setJourneyStepDeferred } from '../lib/lesson-v2/journey.ts';
import { readCompletedNotebookLessons } from '../lib/lesson-v2/notebook-list.ts';
import { completeLesson,saveDraft } from '../lib/lesson-v2/actions.ts';
import { parseSubmission,submitLesson } from '../lib/evidence/submit.ts';
import { createBackup } from '../lib/backup-store.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';
import { addDays } from '../lib/learner-model/rules.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { openAiLanguageVoices } from '../lib/audio/openai-voices.ts';

const subject = journeyBook;
const learner = 'synthetic-journey-owner';
const other = 'synthetic-journey-family';
const now = new Date('2026-03-29T08:00:00Z');
const day = '2026-03-29';
const client = {id:'fixture',scopes:['jobs:plan'],purposes:['daily'],triggers:['scheduled'],learnerIds:[learner]};
const request = {
  kinds:['plan'],max:1,capabilities:['lesson-v3','adaptive-plan','language-plan-v1','language-journey-v1'],
  runner:{name:'fixture',version:'1',model:'fixture'},
};
const calls = {
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-no-provider',SPEAKING_ROOM:{},SPEAKING_ENABLED:'true',
  SPEAKING_PRIVACY_VERIFIED:'true',SPEAKING_ENDPOINT_ZDR_VERIFIED:'true',SPEAKING_PER_LEARNER:'2',SPEAKING_PER_DAY:'8',
};
const noCall = async()=>null;
const migration = readFileSync(new URL('../drizzle/0050_language_journeys.sql',import.meta.url),'utf8');

function seed(t,{source=true,through='0052'}={}) {
  const db = memoryDb({through});
  t.after(()=>db.sqlite.close());
  for (const id of [learner,other]) {
    db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner',?,'learner','active',1)")
      .run(id,id+'@example.test');
    db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(id);
  }
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ ngôn ngữ thử','skill','active','language','de-DE',?,'t','t')`).run(subject,learner,learner);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,created_by,created_at,updated_at)
    VALUES('sub_01010101010101010101',?,'Sổ chung','skill','active','knowledge',?,'t','t')`).run(other,other);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'appointment','Đổi lịch hẹn','active','user','t','t')`).run(skillId,subject,learner);
  if (source) {
    db.sqlite.exec(`INSERT INTO knowledge_versions(seq,id,status,created_by,reason,created_at)
      VALUES(1,'fixture-version','active','fixture','Ghi chú thư viện thử','2026-03-20T08:00:00Z');
      INSERT INTO knowledge_sources(id,url,title,publisher,source_type,read_scope,retrieved_at,language,added_seq,created_by)
      VALUES('fixture-library','https://library.example.test/appointments','Thông báo thử','Thư viện thử','official_doc','full','2026-03-20T08:00:00Z','de',1,'fixture');
      INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq)
      VALUES('fixture-library-note','fixture-library','Giờ hẹn','Stadtbibliothek: Termine am Donnerstag oder Freitag.',1);
      INSERT INTO knowledge_terms(note_id,term,weight) VALUES('fixture-library-note','ngon',4);`);
    db.sqlite.prepare("INSERT INTO knowledge_links(note_id,subject_id,added_seq) VALUES('fixture-library-note',?,1)").run(subject);
  }
  return db;
}

// These queued jobs represent records issued by the previous v2 writer before the contract switch.
async function historicalV2(db, jobId) {
  await db.prepare("UPDATE ai_jobs SET journey_version=1 WHERE id=? AND status='queued' AND language_plan=1").bind(jobId).run();
}

async function start(db,date=now,capability=request,env={}) {
  await queueDaily(db,env,date);
  const queued=await db.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND learning_day=? AND language_plan=1 AND status='queued'")
    .bind(subject,berlinDay(date)).first();
  if (queued) await historicalV2(db,queued.id);
  const [lease] = await leaseJobs(db,client,capability,'test',date,env);
  assert.ok(lease?.jobId);
  const job = await readJob(db,lease.jobId);
  const context = JSON.parse(job.context_snapshot);
  assert.equal(context.languagePlan.protocol,2);
  return {lease,context,job,apply:(body,options={})=>applyResult(db,client,job.id,lease.leaseToken,body,
    options.dryRun ?? false,date,undefined,options.bucket,[],{speaking:options.speaking ?? env})};
}

test('migration preserves an already leased v1 job and defaults future non-language jobs to v1 storage',async t=>{
  const db=seed(t,{through:'0049'});
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,
    expires_at,language_plan,context_snapshot,runner,lease_client_id,lease_token_sha256,lease_expires_at)
    VALUES('job_11111111111111111111','plan','daily','scheduled',?,?,'2026-03-28',40,'leased','frozen','t','t','2099',1,
      '{"languagePlan":{"protocol":1}}','{"languagePlanProtocol":1}','fixture','hash','2099')`).run(learner,subject);
  const before = db.sqlite.prepare("SELECT * FROM ai_jobs WHERE id='job_11111111111111111111'").get();
  db.sqlite.exec(migration);
  const {journey_version,...after} = db.sqlite.prepare("SELECT * FROM ai_jobs WHERE id='job_11111111111111111111'").get();
  assert.equal(journey_version,0);
  assert.deepEqual(after,{...before});
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM language_journeys').get().n,0);
  db.sqlite.exec(readFileSync(new URL('../drizzle/0051_goal_assignment.sql',import.meta.url),'utf8'));
  const general = await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:other,subjectId:'sub_01010101010101010101'},now);
  assert.equal((await readJob(db,general.id)).journey_version,0);
});

test('one v2 scenario is written atomically, read once, replayed and restored by exact receipt',async t=>{
  const db=seed(t);
  db.sqlite.prepare("UPDATE subjects SET status='paused' WHERE learner_id=?").run(other);
  const env = {OPENAI_ENABLED:'true'};
  await beginDailyCron(db,env,now);
  const [manual] = await Promise.all([requestLanguagePlan(db,env,learner,subject,now),queueDaily(db,env,now)]);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE language_plan=1").get().n,1);
  await historicalV2(db,manual.id);
  assert.deepEqual(await leaseJobs(db,client,{...request,capabilities:request.capabilities.slice(0,-1)},'test',now),[]);
  assert.equal(db.sqlite.prepare(`UPDATE ai_jobs SET status='leased',runner='{"languagePlanProtocol":1}' WHERE id=?`).run(manual.id).changes,0);
  const {context,job,apply}=await start(db,now);
  assert.equal(job.journey_version,1);
  assert.equal(context.languagePlan.priority,'read');
  const body=journeyResult(context,[appointmentStep('read'),appointmentStep('write')]);
  const v1=structuredClone(body);
  v1.languagePlan.protocol=1;
  delete v1.languagePlan.scenario;
  for (const step of v1.languagePlan.assignments) {delete step.label;delete step.anchor;}
  assert.equal((await apply(v1,{dryRun:true})).status,422);
  const wrong=journeyResult(context,[appointmentStep('write')]);
  assert.ok((await apply(wrong,{dryRun:true})).errors.some(issue=>issue.code==='journey_core'));
  const disconnected=structuredClone(body);
  disconnected.languagePlan.assignments[1].lesson.items[0].prompt='Viết tin nhắn xin dời lịch hẹn.';
  assert.ok((await apply(disconnected,{dryRun:true})).errors.some(issue=>issue.code==='journey_continuity'));
  const batch=db.batch;
  const fail=t.mock.method(db,'batch',statements=>batch(statements.map(stmt=>stmt.sql.startsWith('INSERT INTO language_journey_steps')
    ? db.prepare('INSERT INTO language_journey_steps(journey_id,ordinal,assignment_id,label,optional) VALUES(?,?,?,?,?)')
      .bind('wrong',0,'other','Thử',0)
    : stmt)));
  await assert.rejects(apply(body));
  fail.mock.restore();
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM language_journeys').get().n,0);

  const saved=await apply(body);
  assert.equal(saved.status,200,JSON.stringify(saved));
  const delivered=saved.outcome.languagePlan.journey;
  assert.equal(delivered.title,scenario.title);
  assert.equal(delivered.steps.length,2);
  assert.deepEqual(await apply(body),{status:200,outcome:saved.outcome,replayed:true});
  await assert.rejects(apply({...body,summary:'Kết quả khác'}),error=>error.status===409);
  const dashboard=await todayFor(db,learner,now);
  assert.deepEqual(dashboard.items.filter(item=>item.subjectId===subject).map(item=>item.id),[delivered.id]);
  assert.equal(dashboard.assignmentSummaries.find(summary=>summary.subjectId===subject).weekAssigned,1);
  assert.equal(await readJourney(db,other,delivered.id,day,noCall),null);
  const detail=await readJourney(db,learner,delivered.id,day,noCall);
  assert.deepEqual(detail.steps.map(step=>step.state),['ready','ready']);
  await saveDraft(db,learner,detail.steps[0].lessonId,{revision:0,answers:{i1:{answer:'b'}}},now);
  assert.equal((await readJourney(db,learner,delivered.id,day,noCall)).steps[0].state,'draft');
  const submitted=await submitLesson(db,learner,detail.steps[0].lessonId,parseSubmission({
    clientSubmissionId:crypto.randomUUID(),draftRevision:1,itemIds:['i1'],answers:{i1:{answer:'b'}},
  }),now);
  assert.equal(submitted.attempts[0].result,'incorrect');
  const lesson = db.sqlite.prepare('SELECT updated FROM learning_lessons WHERE id=?').get(detail.steps[0].lessonId);
  await completeLesson(db,learner,detail.steps[0].lessonId,true,lesson.updated,now);
  assert.equal((await readJourney(db,learner,delivered.id,day,noCall)).nextOrdinal,1);
  assert.equal((await readLanguageCoverage(db,learner,subject,'2026-03-30')).find(row=>row.skill==='read').independent,1);
  assert.equal((await readLanguageCoverage(db,other,subject,'2026-03-30')).reduce((n,row)=>n+row.offered,0),0);

  const snapshot=await createBackup(db,learner,now);
  const restore=memoryDb();
  t.after(()=>restore.sqlite.close());
  const corrupt=structuredClone(snapshot);
  corrupt.tables.language_journey_steps.pop();
  assert.throws(()=>buildRestoreSql(corrupt),/invalid language journey/);
  restore.sqlite.exec(buildRestoreSql(snapshot));
  assert.deepEqual(await readJourney(restore,learner,delivered.id,day,noCall),await readJourney(db,learner,delivered.id,day,noCall));
  restore.sqlite.prepare('DELETE FROM language_journeys WHERE id=?').run(delivered.id);
  assert.equal(restore.sqlite.prepare('SELECT count(*) n FROM language_journey_steps').get().n,0);
  assert.equal((await readLanguageDayPlan(db,learner,subject,day,null)).journeyId,delivered.id);
  await finishDailyCron(db,now,false);
  await reconcileDailyCron(db,now);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'verified');
  db.sqlite.prepare('DELETE FROM language_journey_steps WHERE journey_id=? AND ordinal=1').run(delivered.id);
  await reconcileDailyCron(db,now);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'pending');
});

test('pending feedback and undo block the next day; optional deferral and withdrawal leave the saved core intact',async t=>{
  const db=seed(t,{source:false});
  const author={...request,capabilities:[...request.capabilities,'language-scenario-v1']};
  const {context,apply}=await start(db,now,author,calls);
  const topic=context.languagePlan.speakingTopic;
  assert.ok(topic);
  const shared={title:topic.title,goal:topic.goal,situation:topic.situation+' Bạn đang hẹn với Stadtbibliothek.'};
  const call={type:'call',skill:'speak',label:'Xác nhận lịch hẹn khi gọi',scenario:topic};
  const body=journeyResult(context,[appointmentStep('write'),call],shared);
  const result=await apply(body);
  assert.equal(result.status,200,JSON.stringify(result));
  const {id}=result.outcome.languagePlan.journey;
  const detail=await readJourney(db,learner,id,day,noCall);
  assert.deepEqual(detail.steps.map(step=>step.state),['ready','unavailable']);
  await assert.rejects(setJourneyStepDeferred(db,other,id,1,0,true,now,day),error=>error.status===404);
  await setJourneyStepDeferred(db,learner,id,1,0,true,now,day);
  await setJourneyStepDeferred(db,learner,id,1,0,true,now,day);
  assert.equal((await readJourney(db,learner,id,day,noCall)).steps[1].state,'deferred');
  assert.deepEqual({...((await readLanguageCoverage(db,learner,subject,'2026-03-30')).find(row=>row.skill==='speak'))},
    {skill:'speak',opportunities:1,offered:1,independent:0,supported:0,pending:0,unavailable:0,deferred:1,lastOffered:day});
  const tomorrow=new Date('2026-03-30T06:00:00Z');
  const nextDay='2026-03-30';
  const reader=detail.steps[0].lessonId;
  await saveDraft(db,learner,reader,{revision:0,answers:{i1:{answer:'Kann ich den Termin verschieben?'}}},now);
  const sub = await submitLesson(db,learner,reader,parseSubmission({
    clientSubmissionId:crypto.randomUUID(),draftRevision:1,answers:{i1:{answer:'Kann ich den Termin verschieben?'}},
  }),now);
  const latest = () => db.sqlite.prepare('SELECT updated FROM learning_lessons WHERE id=?').get(reader).updated;
  await completeLesson(db,learner,reader,true,latest(),now);
  assert.equal((await readJourney(db,learner,id,day,noCall)).steps[0].state,'submitted');
  await queueDaily(db,{},tomorrow);
  const nextCount = () => db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND learning_day=?').get(subject,nextDay).n;
  assert.equal(nextCount(),0);
  db.sqlite.prepare("UPDATE submissions SET status='graded',graded_at=? WHERE id=?").run(now.toISOString(),sub.id);
  const archived=(await readCompletedNotebookLessons(db,learner,subject,0,true)).lessons;
  assert.deepEqual(archived.map(row=>[row.id,row.feedback]),[[id,'Đã xong phần chính']]);
  assert.equal((await todayFor(db,learner,now)).assignmentSummaries[0].weekCompleted,0);
  const next=await start(db,tomorrow);
  assert.equal(next.context.languagePlan.lanes.find(lane=>lane.skill==='write').available,true);
  await completeLesson(db,learner,reader,false,latest(),tomorrow);
  await assert.rejects(next.apply(journeyResult(next.context,[appointmentStep('write',{detail:'Đổi hẹn vào buổi sáng.'})])),
    error=>error.status===409);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM language_journeys').get().n,1);
  assert.equal(nextCount(),1);
  await setJourneyStepDeferred(db,learner,id,1,1,false,tomorrow,nextDay);
  await assert.rejects(setJourneyStepDeferred(db,learner,id,1,0,true,tomorrow,nextDay),error=>error.status===409);
  assert.equal((await readJourney(db,learner,id,nextDay,noCall)).steps[1].state,'unavailable');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_calls').get().n,0);
});

test('a call withdrawn after authoring is omitted from the saved scenario',async t=>{
  const db=seed(t,{source:false});
  const author={...request,capabilities:[...request.capabilities,'language-scenario-v1']};
  const {context,apply}=await start(db,now,author,calls);
  const topic=context.languagePlan.speakingTopic;
  assert.ok(topic);
  const shared={title:topic.title,goal:topic.goal,situation:topic.situation+' Bạn đang hẹn với Stadtbibliothek.'};
  const call={type:'call',skill:'speak',label:'Xác nhận lịch hẹn khi gọi',scenario:topic};
  const saved=await apply(journeyResult(context,[appointmentStep('write'),call],shared),{speaking:{}});
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.deepEqual(saved.outcome.languagePlan.journey.steps.map(step=>step.optional),[false]);
  assert.equal(saved.outcome.languagePlan.lanes.find(lane=>lane.skill==='speak').reason,'call_unavailable');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_calls').get().n,0);
});

test('missing opportunities and insufficient minutes produce an explicit empty delivery',async t=>{
  const db=seed(t,{source:false});
  db.sqlite.prepare('UPDATE learner_settings SET daily_target_minutes=4 WHERE user_id=?').run(learner);
  const {context,apply,job}=await start(db,now);
  assert.equal(context.languagePlan.priority,null);
  assert.deepEqual(context.languagePlan.lanes.map(lane=>lane.reason),['no_source','eligible','audio_unavailable','call_unavailable']);
  const result=await apply(journeyResult(context,[],null));
  assert.equal(result.status,200,JSON.stringify(result));
  assert.equal(result.outcome.languagePlan.journey,null);
  assert.equal((await readJob(db,job.id)).status,'cancelled');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM language_journeys').get().n,0);
});

function listeningStep(detail) {
  const step = appointmentStep('write',{detail,label:'Xác nhận lịch qua lời nhắn'});
  step.skill='listen';
  delete step.lesson.gradingMode;
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/lessons/deutsch-listening.json',import.meta.url)));
  const item = fixture.items.find(item=>item.audio);
  step.lesson.items=[{...item,id:'i1',skills:[skillId],prompt:'Nghe lời nhắn của Stadtbibliothek. '+detail,estMinutes:5,
    audio:{...item.audio,lines:item.audio.lines.map((line,i)=>({...line,text:i%2 ? 'Passt Freitag?' : 'Die Stadtbibliothek hat am Freitag Zeit.'}))}}];
  return step;
}

test('repeated Write preference cannot starve enabled Read, Listen or an offered optional call',async t=>{
  const db=seed(t);
  const author={...request,capabilities:[...request.capabilities,'language-scenario-v1','tts'],ttsVoices:openAiLanguageVoices};
  const bucket={head:async()=>({size:512})};
  const selected=new Set();
  let optionalOffers=0;
  let listenOffers=0;
  let previousCall=false;
  for (let i=0;i<7;i++) {
    const date=new Date(addDays(day,i)+'T08:00:00Z');
    const {apply,context,job}=await start(db,date,author,calls);
    const {priority,speakingTopic}=context.languagePlan;
    const detail='Lịch thử ngày '+(i+1)+'.';
    const entry=priority==='listen' ? listeningStep(detail) : appointmentStep(priority,{detail});
    selected.add(priority);
    const attempted=await apply(journeyResult(context,[appointmentStep('write',{detail:'Đề xuất của mô hình.'})]),{dryRun:true});
    if (priority!=='write') assert.ok(attempted.errors.some(issue=>issue.code==='journey_core'));
    const steps=[entry];
    const topic=speakingTopic
      ? {title:speakingTopic.title,situation:speakingTopic.situation+' Liên hệ Stadtbibliothek.',goal:speakingTopic.goal}
      : scenario;
    if (speakingTopic) {
      assert.equal(previousCall,false);
      steps.push({type:'call',skill:'speak',label:'Xác nhận mình nghe đúng giờ',scenario:speakingTopic});
      optionalOffers++;
    }
    previousCall=!!speakingTopic;
    for (const {audio} of entry.lesson.items) if (audio) {
      for (const variant of ['f','m']) {
        const {hash}=await audioVariant(audio,context.tts.voices['de-DE'],variant);
        db.sqlite.prepare(`INSERT OR IGNORE INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
          VALUES(?,'de-DE',?,'{}',1800,512,?,?,?)`).run(hash,audio.rate,'synthetic/'+hash,job.id,date.toISOString());
      }
    }
    const result=await apply(journeyResult(context,steps,topic),{bucket});
    assert.equal(result.status,200,JSON.stringify(result));
    const reader=result.outcome.languagePlan.lanes.find(lane=>lane.readerLessonId).readerLessonId;
    if (priority==='listen') {
      // Correct text fallback is not listening practice. The later Listen uses the actual audio stimulus.
      const listened=++listenOffers>1;
      if (listened) db.sqlite.prepare("UPDATE learning_lessons SET listen_log=? WHERE id=?").run('{"i1":1}',reader);
      await submitLesson(db,learner,reader,parseSubmission({
        clientSubmissionId:crypto.randomUUID(),draftRevision:0,itemIds:['i1'],answers:{i1:{answer:'a'}},
      }),date);
    }
    // Settlement fixture. The real completion action is exercised by the other tests.
    db.sqlite.prepare('UPDATE learning_lessons SET completed_at=? WHERE id=?').run(date.toISOString(),reader);
  }
  assert.deepEqual([...selected].sort(),['listen','read','write']);
  assert.ok(optionalOffers>0);
  const evidence=await readLanguageCoverage(db,learner,subject,addDays(day,7));
  assert.equal(evidence.find(row=>row.skill==='speak').independent,0);
  assert.equal(evidence.find(row=>row.skill==='speak').offered,optionalOffers);
  assert.ok(evidence.find(row=>row.skill==='listen').independent>0);
  assert.ok(evidence.find(row=>row.skill==='listen').independent<evidence.find(row=>row.skill==='listen').offered);
});

test('workerd D1 accepts the prepared v2 batch and reconciles the parent from exact saved artifacts',async t=>{
  const {Miniflare}=await import('miniflare');
  const initial=seed(t,{source:false});
  initial.sqlite.prepare("UPDATE subjects SET status='paused' WHERE learner_id=?").run(other);
  const snapshot=await createBackup(initial,learner,now);
  const mf=new Miniflare({
    modules:true,script:'export default {fetch:()=>new Response()}',d1Databases:{DB:'synthetic-journey'},
    compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat'],
  });
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const definitions=initial.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await db.batch(definitions.map(row=>db.prepare(row.sql)));
  await db.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo','owner@example.test','learner','active',1)")
    .bind(learner).run();
  await db.batch(buildRestoreSql(snapshot).split('\n').filter(Boolean).map(sql=>db.prepare(sql)));
  const before = new Date('2026-03-28T15:00:00Z');
  assert.equal((await queueDaily(db,{},before)).subjects,1);
  const queued = await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject,learningDay:day},before);
  await historicalV2(db,queued.id);
  const [lease] = await leaseJobs(db,client,{...request,jobId:queued.id},'test',before);
  assert.equal(lease.jobId,queued.id);
  const context = JSON.parse((await readJob(db,queued.id)).context_snapshot);
  const {processJob}=await import('../lib/ai/job.mjs');
  const {applyPreparedDaily}=await import('../lib/ai-jobs/result.ts');
  let authorCalls=0;
  await processJob({
    context:async()=>context, heartbeat:async()=>{},fail:async()=>{},
    result:async (_lease,payload,dryRun)=>{
      const response=await applyResult(db,client,queued.id,lease.leaseToken,payload,dryRun,before);
      return {status:response.status,body:response};
    },
    state:async()=>{
      const saved=await readJob(db,queued.id);
      return {status:saved.status,outcome:saved.outcome ? JSON.parse(saved.outcome) : null,resultHash:saved.result_hash};
    },
  },lease,{
    name:'synthetic',run:async({schema})=>{
      authorCalls++;
      assert.equal(schema.properties.languagePlan.properties.protocol.const,2);
      assert.equal(schema.properties.languagePlan.properties.assignments.items.oneOf[0].properties.lesson.properties.items.minItems,1);
      const json=journeyResult(context,[appointmentStep('write')]);
      return {json,usage:json.usage};
    },
  },{getPrompt:()=>''});
  assert.equal(authorCalls,1);
  assert.equal(await db.prepare('SELECT count(*) n FROM prepared_daily_plans').first('n'),1);
  await beginDailyCron(db,{},now);
  assert.deepEqual(await applyPreparedDaily(db,now),{failed:0});
  await finishDailyCron(db,now,false);
  await reconcileDailyCron(db,now);
  const row=await db.prepare('SELECT * FROM daily_cron_runs').first();
  assert.equal(row.status,'verified',row.outcome);
  const id=JSON.parse(row.outcome).subjects[0].journeyId;
  assert.equal((await readJourney(db,learner,id,day,noCall)).steps[0].label,'Viết yêu cầu đổi hẹn');
  assert.equal((await readLanguageDayPlan(db,learner,subject,day,null)).journeyId,id);
  await collectAlerts(db,{},now);
  assert.equal(await db.prepare("SELECT count(*) n FROM alert_events WHERE code LIKE 'nightly-%'").first('n'),0);
  await db.prepare('DELETE FROM daily_cron_runs').run();
  await collectAlerts(db,{},now);
  assert.equal(await db.prepare("SELECT count(*) n FROM alert_events WHERE code='nightly-plan-missing'").first('n'),0);
});
