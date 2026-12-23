import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { seedHistorical, learner, otherLearner, now, lesson as historicalId, writer } from './fixtures/unified-assignment.mjs';
import { engineAssessment, engineBook, engineFamilies, engineGoal, enginePackage, enginePlan, engineSkill, extraEnginePlan } from './fixtures/lesson-engine.mjs';
import { gradeExactRevision2, hasRevision2Evidence } from '../lib/evidence/engine-revision-2.ts';
import { validateLessonPackage } from '../lib/lesson-v2/validate.ts';
import { autoGrade } from '../lib/evidence/autograde.ts';
import { requestDailyNotebookPlan, requestGoalDailyPlan } from '../lib/ai-jobs/request-daily-plan.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { applyResult } from '../lib/ai-jobs/result.ts';
import { processJob } from '../lib/ai/job.mjs';
import { insertLessonV2, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { saveDraft, recordSupport } from '../lib/lesson-v2/actions.ts';
import { parseSubmission, submitLesson } from '../lib/evidence/submit.ts';
import { recoverAssessmentHandoff } from '../lib/ai-jobs/assessment-recovery.ts';
import { createDispute, resolveDispute } from '../lib/disputes/service.ts';
import { parseLimits } from '../lib/subjects/policy.ts';
import { frameworkFor } from '../lib/roadmap/frameworks.ts';
import { evidenceStrength } from '../lib/evidence/strength.ts';
import { createBackup } from '../lib/backup-store.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';
import { createRequest, parseRequest, readRequest } from '../lib/requests/service.ts';
import { consumeOpenAi } from '../build/openai-queue.ts';
import { assertManagedWrittenCurrent } from '../lib/ai-jobs/managed-engine.ts';

for (const family of engineFamilies) test(`synthetic text acceptance: ${family.framework} ${family.level} ${family.strand}`, () => {
  const lesson = enginePackage(engineSkill,family);
  assert.equal(validateLessonPackage(lesson).lesson,null);
  assert.deepEqual(validateLessonPackage(lesson,{managedEngine:true,adaptive:true,frameworkKey:family.framework}).issues,[]);
  assert.equal(gradeExactRevision2(lesson.items[0].key,'["a"]').result,'correct');
  assert.equal(gradeExactRevision2(lesson.items[0].key,'["a","a"]').result,'incorrect');
  assert.equal(gradeExactRevision2(lesson.items[0].key,'["z"]').result,'incorrect');
});

test('revision 2 parses finite fractions and requires the stored unit', () => {
  const key = enginePackage().items[1].key;
  assert.equal(gradeExactRevision2(key,'4/2 kg').result,'correct');
  assert.equal(gradeExactRevision2(key,'2').result,'incorrect');
  assert.equal(gradeExactRevision2(key,'4/0 kg').result,'incorrect');
  assert.equal(gradeExactRevision2(key,'2 g').result,'incorrect');
  assert.throws(()=>gradeExactRevision2(key,'2.000 kg'),/Bạn muốn viết/);
  assert.equal(autoGrade(key,'2').result,'correct');
});

test('revision 2 compares exact rational magnitudes and bounds both sides', () => {
  const lesson = enginePackage();
  const key = lesson.items[1].key;
  for (const [value, wrong, equivalent] of [
    ['0.0000000000000001', '0 kg', '0,0000000000000001 kg'],
    ['10000000000000000', '10000000000000001 kg', '20000000000000000/2 kg'],
    ['1/3', '0.3333333333333333 kg', '2/6 kg'],
    ['-0.125', '0.125 kg', '-1/8 kg'],
  ]) {
    key.value = value;
    assert.deepEqual(validateLessonPackage(lesson,{managedEngine:true}).issues,[]);
    assert.equal(gradeExactRevision2(key,wrong).result,'incorrect');
    assert.equal(gradeExactRevision2(key,equivalent).result,'correct');
  }
  key.value = '2';
  key.tolerance = 0.1;
  assert.equal(gradeExactRevision2(key,'2,1 kg').result,'correct');
  assert.equal(gradeExactRevision2(key,'2,10000000000000001 kg').result,'incorrect');
  assert.equal(gradeExactRevision2(key,'0'.repeat(41)+'2 kg').result,'incorrect');
  key.value = '1/0';
  assert.equal(validateLessonPackage(lesson,{managedEngine:true}).lesson,null);
});

test('revision 2 rejects punctuation and word fragments as evidence', () => {
  const answer = 'Mỗi túi có khối lượng 6/3 kg. Kết quả là 2 kg.';
  for (const quote of ['.', 'túi', 'ỗi túi', '6/3 k', 'Đoạn không có']) assert.equal(hasRevision2Evidence(quote,answer),false);
  for (const quote of ['Mỗi túi', '6/3 kg', '6/3', '2 kg']) assert.equal(hasRevision2Evidence(quote,answer),true);
});

const client = {id:'fixture',scopes:['jobs:plan','jobs:assess'],purposes:['daily','submission','request'],triggers:['scheduled','on_demand','deferred']};
const input = {capabilities:['lesson-v3','roadmap-v2','adaptive-plan','goal-assignment-v1'],max:1,runner:{name:'synthetic',version:'1',model:'fixture'}};

function seedEngineBook(db) {
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,role,updated) VALUES(?,'adult','t')").run(learner);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ kiểm tra phiên bản','skill','active',?,'AI',1,?,'t','t')`).run(engineBook,learner,engineGoal,learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'engine','Đọc dữ kiện','active','user','t','t')`).run(engineSkill,engineBook,learner);
  db.setSqlClock(now);
}

for (const mode of [null,'learn','practice','personal']) test(`adult Luyện thêm admits ${mode ?? 'legacy'} alone`, async t => {
  const db = memoryDb({through:'0101'});
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  seedEngineBook(db);
  const bindings = {...(mode ? {ADAPTIVE_PILOT_SUBJECT_ID:engineBook} : {}),
    ...(['learn','personal'].includes(mode) ? writer : {}), LEARN_ENGINE_REV2_EXTRA_ENABLED:'true'};
  const clientRequestId = crypto.randomUUID();
  const payload = parseRequest({subjectId:engineBook,clientRequestId,...(mode ? {mode,note:mode==='personal'?'Ôn phép chia':''} :
    {kind:'extra_practice',text:'',urgency:'now'})});
  const make = () => createRequest(db,bindings,learner,learner,payload,now);
  db.setSqlClock(undefined);
  const request = await make();
  assert.equal((await make()).id,request.id);
  db.setSqlClock(now);
  const [lease] = await leaseJobs(db,client,{...input,kinds:['plan'],purposes:['request']},'test',now,bindings);
  const job = await readJob(db,lease.jobId);
  const context = JSON.parse(job.context_snapshot);
  assert.deepEqual(context.managedEngineExtra,{version:1,jobId:job.id,requestId:request.id,subjectId:engineBook,
    subjectRevision:context.subjects[0].revision,kind:'extra_practice',mode});
  assert.equal(context.managedEngineSubjectIds,undefined);
  const body = extraEnginePlan(context);
  if (context.adaptive?.roadmapTask === 'replan') {
    body.subjects[0].openingSteps = Array.from({length:5},(_,i)=>({
      title:'Bước '+i,objective:'Vận dụng phép chia',situation:'Bài mô phỏng',skills:[engineSkill],
      requires:[],band:2,kind:'mixed',
    }));
  }
  const apply = (result=body, issuance='true', dry=false) => applyResult(db,client,job.id,lease.leaseToken,result,dry,now,
    undefined,undefined,[],{managedExtraIssuance:issuance});
  await assert.rejects(apply(body,'false'), /quyền cấp bài thêm/);
  const wrongBook = structuredClone(body);
  wrongBook.explorations[0].subjectId = 'sub_05400000000000000001';
  assert.equal((await apply(wrongBook,'true',true)).status,422);
  const old = structuredClone(body);
  delete old.explorations[0].lesson.engineRevision;
  assert.equal((await apply(old,'true',true)).status,422);
  if (!mode) {
    const changed = db.batch;
    db.batch = async statements => {
      db.sqlite.prepare("UPDATE learner_requests SET kind='explore' WHERE id=?").run(request.id);
      return changed(statements);
    };
    await assert.rejects(apply(),/Dữ liệu vừa thay đổi/);
    db.batch = changed;
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals').get().n,0);
    assert.equal((await readJob(db,job.id)).status,'leased');
    db.sqlite.prepare("UPDATE learner_requests SET kind='extra_practice' WHERE id=?").run(request.id);
  }
  const saved = await apply();
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal(saved.outcome.extraLessonIds.length,1);
  const [id] = saved.outcome.extraLessonIds;
  assert.equal((await make()).resultLessonId,id);
  await assert.rejects(readRequest(db,otherLearner,request.id),{status:404});
  await assert.rejects(readLessonV2(db,otherLearner,id),{status:404});
  assert.equal((await apply(body,'false')).replayed,true);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE purpose='request'").get().n,1);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE subject_id=? AND slot='primary'").get(engineBook).n,0);
  const row = db.sqlite.prepare(`SELECT l.slot,e.goal_metadata_hash,p.payload
    FROM learning_lessons l JOIN lesson_engine_seals e ON e.lesson_id=l.id
    JOIN lesson_items p ON p.lesson_id=l.id AND p.item_id='i3' WHERE l.id=?`).get(id);
  assert.equal(row.slot,'extra');
  assert.equal(Boolean(row.goal_metadata_hash),Boolean(context.goalAssignment));
  assert.equal(JSON.parse(row.payload).rubric,undefined);
});

for (const stage of ['success','before fetch','after fetch']) test(`native Queue checks Luyện thêm authority: ${stage}`, async t => {
  const db = memoryDb({through:'0101'});
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  seedEngineBook(db);
  db.setSqlClock(undefined);
  db.sqlite.prepare(`WITH steps(ord) AS (VALUES(1),(2),(3),(4))
    INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,skill_ids,band,status,origin,created_at,updated_at)
    SELECT ?||':s'||ord,?,?,ord,'Phép chia','Giải thích',json_array(?),1,'planned','user','t','t' FROM steps`)
    .run(engineBook,learner,engineBook,engineSkill);
  const env = {...writer, DB:db, OPENAI_ENABLED:'true', OPENAI_API_KEY:'synthetic-local',
    LEARN_ENGINE_REV2_EXTRA_ENABLED:'true', ADAPTIVE_PILOT_SUBJECT_ID:engineBook};
  const request = await createRequest(db,env,learner,learner,parseRequest({
    subjectId:engineBook,mode:'personal',note:'Ôn phép chia',clientRequestId:crypto.randomUUID(),
  }),now);
  const {job_id:jobId} = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(request.id);
  const changeAuthority = () => db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner);
  t.mock.timers.enable({apis:['Date'],now});
  if (stage === 'before fetch') {
    const prepare = db.prepare;
    db.prepare = query => {
      if (query.startsWith('UPDATE ai_jobs SET openai_calls=openai_calls+1')) changeAuthority();
      return prepare(query);
    };
  }
  const calls = [];
  await consumeOpenAi({messages:[{body:{jobId},ack(){},retry(){assert.fail('Unexpected Queue retry');}}]},env,()=>'',async (url,options)=>{
    const snapshot = JSON.parse((await readJob(db,jobId)).context_snapshot);
    const schema = JSON.parse(JSON.parse(options.body).input.split('\n')[1]);
    calls.push({path:new URL(url).pathname,engine:schema.properties.explorations.items.properties.lesson.properties.engineRevision,
      requestId:snapshot.managedEngineExtra?.requestId});
    const result = extraEnginePlan(snapshot);
    if (stage === 'after fetch') changeAuthority();
    return Response.json({status:'completed',model:JSON.parse(options.body).model,
      usage:{input_tokens:10,output_tokens:20,input_tokens_details:{cached_tokens:0,cache_write_tokens:0}},
      output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
  });
  const job = await readJob(db,jobId);
  assert.deepEqual(calls, stage === 'before fetch' ? [] : [{path:'/v1/responses',engine:{const:2},requestId:request.id}]);
  assert.equal(job.openai_calls,calls.length);
  assert.equal(job.speech_calls,0);
  const receipt = await readRequest(db,learner,request.id);
  assert.equal(receipt.status,stage === 'success' ? 'done' : 'in_job');
  assert.equal(Boolean(receipt.resultLessonId),stage === 'success');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals').get().n,Number(stage === 'success'));
});

for (const excluded of ['flag off','child','sensitive','explore','other requester']) test(`Luyện thêm preserves the existing path for ${excluded}`, async t => {
  const db = memoryDb({through:'0101'});
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  seedEngineBook(db);
  db.setSqlClock(undefined);
  if (excluded === 'child') db.sqlite.prepare("UPDATE learner_settings SET role='child'").run();
  if (excluded === 'sensitive') db.sqlite.prepare("UPDATE subjects SET sensitivity='clinical' WHERE id=?").run(engineBook);
  const request = await createRequest(db,{},learner,excluded === 'other requester' ? otherLearner : learner,parseRequest({
    subjectId:engineBook,kind:excluded === 'explore' ? 'explore' : 'extra_practice',text:'Ôn phép chia',urgency:'now',
  }),now);
  db.setSqlClock(now);
  const [lease] = await leaseJobs(db,client,{...input,kinds:['plan'],purposes:['request']},'test',now,{
    LEARN_ENGINE_REV2_ENABLED:'true',...(excluded !== 'flag off' && {LEARN_ENGINE_REV2_EXTRA_ENABLED:'true'}),
  });
  const {context_snapshot} = await readJob(db,lease.jobId);
  const snapshot = JSON.parse(context_snapshot);
  assert.equal(snapshot.managedEngineExtra,undefined);
  if (excluded !== 'flag off') return;
  const legacy = extraEnginePlan(snapshot);
  const apply = body => applyResult(db,client,lease.jobId,lease.leaseToken,body,true,now,undefined,undefined,[],
    {managedExtraIssuance:'true'});
  assert.equal((await apply(legacy)).status,422);
  const lesson = legacy.explorations[0].lesson;
  delete lesson.engineRevision;
  for (const item of lesson.items.slice(0,2)) {
    item.input = 'short';
    delete item.key;
    delete item.choices;
    item.rubric = structuredClone(lesson.items[2].rubric);
  }
  const saved = await applyResult(db,client,lease.jobId,lease.leaseToken,legacy,false,now,undefined,undefined,[],
    {managedExtraIssuance:'true'});
  assert.equal(saved.status,200,JSON.stringify(saved));
  const [id] = saved.outcome.extraLessonIds;
  assert.equal((await readRequest(db,learner,request.id)).resultLessonId,id);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals').get().n,0);
  const answers = {i1:{answer:'2 kg'}};
  await saveDraft(db,learner,id,{revision:0,answers},now);
  await recordSupport(db,learner,id,'i1','solution');
  const submission = parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:1,answers});
  const attempt = await submitLesson(db,learner,id,submission,now);
  assert.equal((await submitLesson(db,learner,id,submission,now)).id,attempt.id);
  assert.deepEqual(db.sqlite.prepare(`SELECT a.item_id,g.result,g.engine_revision FROM attempts a
    JOIN grades g ON g.id=a.current_grade_id WHERE a.submission_id=?`).all(attempt.id)
    .map(row=>[row.item_id,row.result,row.engine_revision]),[['i1','incorrect',1]]);
});

test('Goal primary writer seals the issue and a delayed worker grades only the submitted basis', async t => {
  const db = memoryDb({through:'0100'}), restored = memoryDb({through:'0101'});
  t.after(() => { db.sqlite.close(); restored.sqlite.close(); });
  seedHistorical(db);
  const historical = db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(historicalId);
  seedEngineBook(db);
  const before = enginePackage();
  delete before.engineRevision;
  delete before.gradingMode;
  before.kind = 'exploration';
  for (const item of before.items) item.prompt = 'Mẫu trước phiên bản mới. ' + item.prompt;

  const legacyId = await insertLessonV2(db,{lesson:before,subjectId:engineBook,learnerId:learner,day:'2026-03-28',now});
  const oldDraft = {i2:{answer:'2'}};
  await saveDraft(db,learner,legacyId,{revision:0,answers:oldDraft},now);
  const oldRequest = parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:1});
  const beforeDeployment = await readLessonV2(db,learner,legacyId);
  const bindings = {...writer,OPENAI_ENABLED:'true',LEARN_ENGINE_REV2_ENABLED:'true'};
  const {id} = await requestGoalDailyPlan(db,bindings,learner,engineBook,now);
  const [lease] = await leaseJobs(db,client,{...input,jobId:id,kinds:['plan']},'test',now,bindings);
  const context = JSON.parse((await readJob(db,id)).context_snapshot);
  assert.deepEqual(context.managedEngineSubjectIds,[engineBook]);
  const result = enginePlan(context);
  const apply = (body,dry=false) => applyResult(db,client,id,lease.leaseToken,body,dry,now,undefined,undefined,[],{managedEngineIssuance:bindings.LEARN_ENGINE_REV2_ENABLED});
  const authorJob = await readJob(db,id);
  await assert.rejects(assertManagedWrittenCurrent(db,authorJob,context), error=>error.status===409);
  db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner);
  await assert.rejects(assertManagedWrittenCurrent(db,authorJob,context,'true'), error=>error.status===409);
  await assert.rejects(apply(result), error=>error.status===409);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
  db.sqlite.prepare("UPDATE learner_settings SET role='adult' WHERE user_id=?").run(learner);
  const downgraded = structuredClone(result);
  delete downgraded.subjects[0].primaryLesson.engineRevision;
  assert.equal((await apply(downgraded,true)).status,422);
  const hub = {
    context:async()=>context, heartbeat:async()=>({}), state:async()=>{
      const saved = await readJob(db,id);
      return {status:saved.status,outcome:saved.outcome&&JSON.parse(saved.outcome)};
    },
    result:async(_lease,body,dry)=>{const response=await apply(body,dry);return {status:response.status,body:response};},
    fail:async(_lease,reason)=>assert.fail(reason),
  };
  const events=[];
  const processed = await processJob(hub,lease,{name:'openai',queueVision:true,async run({schema,system}) {
    assert.match(system,/engineRevision=2/);
    const primary = schema.properties.subjects.items.properties.primaryLesson.anyOf.find(branch => branch.type === 'object');
    assert.equal(primary.properties.engineRevision.const,2);
    assert.ok(primary.properties.items.items.anyOf.some(branch=>branch.properties.input.const==='choice'));
    return {json:result,usage:result.usage};
  }},{log:event=>events.push(event)});
  assert.equal(processed.status,'succeeded',JSON.stringify(events));
  const {delivery:{lessonId}} = JSON.parse((await readJob(db,id)).outcome).goalAssignment;
  assert.equal(db.sqlite.prepare('SELECT lesson_id FROM lesson_engine_seals').get().lesson_id,lessonId);
  const readIssued = () => db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(lessonId);
  const issuedBeforeMigration = readIssued();
  const baselineBackup = await createBackup(db,learner,now);
  const oldRestore = memoryDb({through:'0100'}), upgradedRestore = memoryDb({through:'0101'});
  t.after(() => { oldRestore.sqlite.close(); upgradedRestore.sqlite.close(); });
  const sql = buildRestoreSql(baselineBackup);
  for (const target of [oldRestore,upgradedRestore]) {
    target.sqlite.exec(sql);
    assert.deepEqual(await readLessonV2(target,learner,legacyId),beforeDeployment);
    assert.deepEqual(target.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(lessonId),issuedBeforeMigration);
    assert.deepEqual(target.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  }
  db.sqlite.exec(readFileSync(new URL('../drizzle/0101_lesson_engine_listening.sql',import.meta.url),'utf8'));
  assert.deepEqual(readIssued(),issuedBeforeMigration);
  assert.equal(db.sqlite.prepare('SELECT lesson_id FROM lesson_engine_seals').get().lesson_id,lessonId);
  assert.throws(()=>db.sqlite.prepare("INSERT OR REPLACE INTO lesson_engine_seals VALUES(?,'altered')").run(lessonId),/lesson_engine_seal_invalid/);
  const view = await readLessonV2(db,learner,lessonId);
  assert.equal(view.items[0].choices[0].text,result.subjects[0].primaryLesson.items[0].choices[0].text);
  assert.equal(view.items[0].key,undefined);
  assert.equal(view.items[2].rubric,undefined);
  const projection = db.sqlite.prepare("SELECT payload FROM lesson_items WHERE lesson_id=? AND item_id='i3'").get(lessonId);
  assert.equal(JSON.parse(projection.payload).rubric,undefined);

  assert.throws(()=>db.sqlite.prepare("UPDATE goal_assignments SET metadata='{}' WHERE lesson_id=?").run(lessonId),/lesson_engine_frozen/);
  assert.deepEqual(await readLessonV2(db,learner,legacyId),beforeDeployment);
  await assert.rejects(saveDraft(db,learner,legacyId,{revision:0,answers:{}},now),/thiết bị khác/);
  const legacySub = await submitLesson(db,learner,legacyId,oldRequest,now);
  const legacyGrade = db.sqlite.prepare('SELECT g.* FROM grades g JOIN attempts a ON a.id=g.attempt_id WHERE a.submission_id=?').get(legacySub.id);
  assert.equal(legacyGrade.engine_revision,1);
  assert.equal(legacyGrade.result,'correct');
  assert.equal((await submitLesson(db,learner,legacyId,oldRequest,now)).id,legacySub.id);
  assert.throws(()=>db.sqlite.prepare("UPDATE learning_lessons SET payload=json_remove(payload,'$.engineRevision') WHERE id=?").run(lessonId),/lesson_engine_frozen/);
  assert.throws(()=>db.sqlite.prepare("UPDATE lesson_items SET payload=json_set(payload,'$.key.correct[0]','b') WHERE lesson_id=?").run(lessonId),/lesson_engine_frozen/);
  assert.throws(()=>db.sqlite.prepare("INSERT INTO lesson_items SELECT lesson_id,'i9',learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,flag,created_at,stimulus,audio_hash_f,audio_hash_m FROM lesson_items WHERE lesson_id=? AND item_id='i1'").run(lessonId),/lesson_engine_frozen/);
  const text = 'Chia 6 kg cho 3 thì được 2 kg mỗi túi.';
  const answers={i1:{answer:'["a"]'},i2:{answer:'2'},i3:{answer:text}};
  await saveDraft(db,learner,lessonId,{revision:0,answers},now);
  await assert.rejects(saveDraft(db,learner,lessonId,{revision:0,answers:{}},now),/thiết bị khác/);
  await recordSupport(db,learner,lessonId,'i3','hint1');
  const submission = parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:1,answers});
  assert.throws(()=>db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at)
    VALUES('old-client',?,?,'old-client','hash','grading','t')`).run(learner,lessonId),/lesson_engine_writer_required/);
  const [first,retry] = await Promise.all([submitLesson(db,learner,lessonId,submission,now),submitLesson(db,learner,lessonId,submission,now)]);
  assert.equal(first.id,retry.id);
  const grades = () => db.sqlite.prepare(`SELECT a.id,a.item_id,a.support,a.answer,g.result,g.engine_revision,g.rubric_scores
    FROM attempts a LEFT JOIN grades g ON a.current_grade_id=g.id WHERE a.submission_id=? ORDER BY a.item_id`).all(first.id);
  assert.deepEqual(grades().map(row=>[row.item_id,row.result,row.engine_revision]),[['i1','correct',2],['i2','incorrect',2],['i3',null,null]]);
  const attempt = grades().at(-1);
  assert.equal(attempt.support,'hint1');
  assert.throws(()=>db.sqlite.prepare("UPDATE attempts SET answer='Changed' WHERE id=?").run(attempt.id),/lesson_engine_basis_frozen/);
  assert.throws(()=>db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
    VALUES('old-grade',?,'ai','correct',1,'Wrong engine','t')`).run(attempt.id),/lesson_engine_grader_required/);
  await saveDraft(db,learner,lessonId,{revision:2,answers:{...answers,i3:{answer:'Bản nháp mới'}}},now);
  const next = new Date(+now+60_000);
  db.setSqlClock(next);
  await recoverAssessmentHandoff(db,{...bindings, OPENAI_API_KEY:'synthetic-local', AI_QUEUE:{send:async()=>{}}},next);
  const assessmentId = db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(first.id).ai_job_id;
  assert.ok(assessmentId);
  const [initial] = await leaseJobs(db,client,{...input,jobId:assessmentId,kinds:['assess']},'test',next,{});
  const firstBasis = JSON.parse((await readJob(db,assessmentId)).context_snapshot);
  db.sqlite.prepare("UPDATE subjects SET instructions='Tiêu chí mới',level='Mức mới' WHERE id=?").run(engineBook);
  const delayed = new Date(+next+16*60_000);
  db.setSqlClock(delayed);
  const [second] = await leaseJobs(db,client,{...input,jobId:assessmentId,kinds:['assess']},'test',delayed,{});
  assert.notEqual(initial.leaseToken,second.leaseToken);
  const basis = JSON.parse((await readJob(db,assessmentId)).context_snapshot);
  assert.equal(basis.engineRevision,2);
  assert.equal(basis.issuedStimulus,firstBasis.issuedStimulus);
  assert.match(basis.issuedStimulus,/6 kg/);
  assert.match(basis.issuedStimulus,/Bảng dữ kiện thử trong lớp học/);
  assert.equal(basis.attempts[0].answer,text);
  assert.equal(basis.attempts[0].support,'hint1');
  assert.deepEqual(basis.attempts[0].rubric,firstBasis.attempts[0].rubric);
  const fabricated = engineAssessment(basis,'Không tồn tại trong bài làm');
  await assert.rejects(applyResult(db,client,assessmentId,initial.leaseToken,fabricated,false,delayed));
  const oldSemantics = structuredClone(fabricated);
  oldSemantics.usage.model='legacy';
  assert.equal((await applyResult(db,client,assessmentId,second.leaseToken,oldSemantics,true,delayed)).status,422);
  const applyGrade = (body,dry=false) => applyResult(db,client,assessmentId,second.leaseToken,body,dry,delayed);
  const grade = engineAssessment(basis,'.');
  grade.grades[0].errors = [{skillId:basis.attempts[0].skills[0],label:'Không đủ căn cứ',category:'unknown',evidence:'Chia 6 kg'}];
  const assessing = await readJob(db,assessmentId);
  const savedWhilePending = await readLessonV2(db,learner,lessonId);
  db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner);
  await assert.rejects(assertManagedWrittenCurrent(db,assessing,basis), error=>error.status===409);
  await assert.rejects(applyGrade(grade), error=>error.status===409);
  assert.deepEqual(await readLessonV2(db,learner,lessonId),savedWhilePending);
  assert.equal(grades().at(-1).result,null);
  db.sqlite.prepare("UPDATE learner_settings SET role='adult' WHERE user_id=?").run(learner);
  await assertManagedWrittenCurrent(db,assessing,basis);
  const firstAssessmentHub = {
    context:async()=>basis, heartbeat:async()=>({}), state:async()=>{
      const saved = await readJob(db,assessmentId);
      return {status:saved.status,outcome:saved.outcome&&JSON.parse(saved.outcome)};
    },
    result:async(_lease,body,dry)=>{const response=await applyGrade(body,dry);return {status:response.status,body:response};},
    fail:async(_lease,reason)=>assert.fail(reason),
  };
  let missingStimulusFailed = false;
  const noStimulus = await processJob({
    ...firstAssessmentHub,context:async()=>({...basis,issuedStimulus:undefined}),
    fail:async(_lease,reason)=>{ assert.match(reason,/Thiếu ngữ liệu/); missingStimulusFailed = true; },
  },second,{name:'openai',queueVision:true,async run(){assert.fail('Unexpected adapter call');}});
  assert.equal(noStimulus.status,'returned');
  assert.equal(missingStimulusFailed,true);
  const reviewedMissing = await processJob(firstAssessmentHub,second,{name:'openai',queueVision:true,async run({user}) {
    const sent = JSON.parse(user);
    assert.deepEqual(JSON.parse(sent.issuedStimulus),JSON.parse(basis.issuedStimulus));
    assert.deepEqual(JSON.parse(sent.issuedStimulus).knowledge[0].rows,[['Ba túi cùng loại có tổng khối lượng 6 kg.']]);
    assert.equal(JSON.parse(sent.issuedStimulus).situation,'Bảng dữ kiện thử trong lớp học.');
    return {json:grade,usage:grade.usage};
  }});
  assert.equal(reviewedMissing.status,'succeeded',JSON.stringify(reviewedMissing));
  assert.equal(grades().at(-1).result,'ungradable');
  assert.equal(grades().at(-1).engine_revision,2);
  assert.equal(grades().at(-1).rubric_scores,'[]');
  assert.equal(db.sqlite.prepare('SELECT errors FROM grades WHERE attempt_id=?').get(attempt.id).errors,'[]');
  assert.equal((await applyGrade(grade)).replayed,true);
  assert.equal(evidenceStrength('ungradable','hint1',1),null);
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(historicalId),historical);
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM grades WHERE id=?').get(legacyGrade.id),legacyGrade);

  const revisedText = 'Mỗi túi có khối lượng 6/3 kg. Kết quả là 2 kg.';
  const edit = parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:3,answers:{...answers,i3:{answer:revisedText}}});
  const resubmission = await submitLesson(db,learner,lessonId,edit,delayed);
  await recoverAssessmentHandoff(db,{...bindings, OPENAI_API_KEY:'synthetic-local', AI_QUEUE:{send:async()=>{}}},delayed);
  const nextId = db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(resubmission.id).ai_job_id;
  const [nextLease] = await leaseJobs(db,client,{...input,jobId:nextId,kinds:['assess']},'test',delayed,{});
  const nextBasis = JSON.parse((await readJob(db,nextId)).context_snapshot);
  const realQuote = engineAssessment(nextBasis,'6/3 kg');
  realQuote.grades[0].rubricScores[1].points = 0;
  const grounded = {skillId:nextBasis.attempts[0].skills[0],patternId:null,label:'Thiếu giải thích phép chia',
    category:'application',evidence:'6/3 kg'};
  realQuote.grades[0].errors = [grounded, {...grounded,evidence:'3 k'}, {...grounded,evidence:'không có'},
    {...grounded,skillId:'sk_otherFixture01'}, {...grounded,label:'Liên hệ test@example.org'}];
  const gradeHub = {
    context:async()=>nextBasis, heartbeat:async()=>({}), state:async()=>{
      const saved = await readJob(db,nextId);
      return {status:saved.status,outcome:saved.outcome&&JSON.parse(saved.outcome)};
    },
    result:async(_lease,body,dry)=>{
      const response=await applyResult(db,client,nextId,nextLease.leaseToken,body,dry,delayed);
      return {status:response.status,body:response};
    },
    fail:async(_lease,reason)=>assert.fail(reason),
  };
  const reviewed = await processJob(gradeHub,nextLease,{name:'openai',queueVision:true,async run({system,user,modelOverride}) {
    assert.match(system,/Chấm bài bản 2/);
    assert.match(system,/tiêu chí mất điểm/);
    assert.deepEqual(JSON.parse(user).attempts[0].skills,nextBasis.attempts[0].skills);
    assert.equal(modelOverride,'gpt-6.2-sol');
    assert.match(user,/6\/3 kg/);
    assert.doesNotMatch(user,/Tiêu chí mới|Bản nháp mới/);
    return {json:realQuote,usage:realQuote.usage};
  }});
  assert.equal(reviewed.status,'succeeded',JSON.stringify(reviewed));
  const assessed = db.sqlite.prepare('SELECT g.* FROM grades g JOIN attempts a ON a.id=g.attempt_id WHERE a.submission_id=?').get(resubmission.id);
  assert.equal(assessed.engine_revision,2);
  assert.equal(assessed.result,'partial');
  assert.equal(assessed.score,2/3);
  assert.deepEqual(JSON.parse(assessed.errors),[grounded]);
  assert.equal(db.sqlite.prepare('SELECT occurrences FROM error_patterns WHERE skill_id=? AND label=?')
    .get(grounded.skillId,grounded.label)?.occurrences,1);
  assert.equal(JSON.parse(assessed.rubric_scores)[0].quote,'6/3 kg');
  assert.equal(grades().at(-1).result,'ungradable');
  const managedAttempt = assessed.attempt_id;
  assert.throws(()=>db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
    VALUES('wrong-human',?,'admin','correct',1,'Wrong engine','t')`).run(managedAttempt),/lesson_engine_grader_required/);
  const disputed = await createDispute(db,{},learner,learner,managedAttempt,{reason:'answer_correct',message:'Xin xem lại.',recheck:true},delayed);
  assert.equal(disputed.status,'needs_human');
  const resolution = await resolveDispute(db,learner,disputed.id,{id:'synthetic-admin',asAdmin:true},
    {decision:'set',result:'correct',score:1,feedback:'Đã đối chiếu phép tính.',note:'Đã xem lại.'},delayed);
  assert.equal(resolution.status,'overturned');
  const readHistory = source => source.sqlite.prepare(`SELECT g.id,g.engine_revision,g.grader,g.result,g.superseded_by,a.current_grade_id
    FROM grades g JOIN attempts a ON a.id=g.attempt_id WHERE a.id=? ORDER BY g.grader`).all(managedAttempt);
  const history = readHistory(db);
  assert.deepEqual(history.map(row=>[row.engine_revision,row.grader,row.result]),[[2,'admin','correct'],[2,'ai','partial']]);
  assert.equal(history[1].superseded_by,history[0].id);
  assert.equal(history[1].current_grade_id,history[0].id);

  const firstGrade = db.sqlite.prepare('SELECT current_grade_id FROM attempts WHERE id=?').get(grades()[0].id).current_grade_id;
  assert.throws(()=>db.sqlite.prepare('DELETE FROM grades WHERE id=?').run(firstGrade),/FOREIGN KEY/);
  const backup = await createBackup(db,'test',delayed);
  assert.throws(()=>buildRestoreSql({...backup,tables:{...backup.tables,lesson_engine_seals:[]}}),/invalid lesson engine seal/);
  restored.sqlite.exec(buildRestoreSql(backup));
  assert.equal(restored.sqlite.prepare('SELECT lesson_id FROM lesson_engine_seals').get().lesson_id,lessonId);
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.deepEqual(readHistory(restored),history);
  assert.equal(restored.sqlite.prepare('SELECT count(*) n FROM lesson_engine_delete_fence').get().n,0);
  const deleteRows = [
    restored.prepare('DELETE FROM disputes WHERE id=?').bind(disputed.id),
    restored.prepare('DELETE FROM grades WHERE attempt_id IN (SELECT id FROM attempts WHERE lesson_id=?)').bind(lessonId),
    restored.prepare('DELETE FROM attempts WHERE lesson_id=?').bind(lessonId),
    restored.prepare('DELETE FROM assessment_work WHERE lesson_id=?').bind(lessonId),
    restored.prepare('DELETE FROM submissions WHERE lesson_id=?').bind(lessonId),
  ];
  await assert.rejects(restored.batch(deleteRows),/FOREIGN KEY/);
  assert.deepEqual(readHistory(restored),history);
  await restored.batch([...deleteRows,restored.prepare('DELETE FROM learning_lessons WHERE id=? AND user_id=?').bind(lessonId,learner)]);
  assert.deepEqual(readHistory(restored),[]);
  assert.equal(restored.sqlite.prepare('SELECT count(*) n FROM lesson_engine_delete_fence').get().n,0);
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);

  const { Miniflare } = await import('miniflare');
  const mf = new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'synthetic-lesson-engine'},compatibilityDate:'2026-05-15'});
  t.after(()=>mf.dispose());
  const workerDb = await mf.getD1Database('DB');
  const definitions = db.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await workerDb.batch(definitions.map(row=>workerDb.prepare(row.sql)));
  await workerDb.batch(buildRestoreSql(backup).trim().split('\n').map(sql=>workerDb.prepare(sql)));
  const workerDelete = deleteRows.map(row=>workerDb.prepare(row.sql).bind(...row.params));
  await assert.rejects(workerDb.batch(workerDelete),/FOREIGN KEY/);
  const learnerLesson = workerDb.prepare('SELECT id FROM learning_lessons WHERE id=? AND user_id=?').bind(lessonId,learner);
  assert.equal((await learnerLesson.first()).id,lessonId);
  await workerDb.batch([...workerDelete,workerDb.prepare('DELETE FROM learning_lessons WHERE id=? AND user_id=?').bind(lessonId,learner)]);
  assert.equal(await learnerLesson.first(),null);
  assert.deepEqual((await workerDb.prepare('PRAGMA foreign_key_check').all()).results,[]);

});

for (const timing of ['before lease', 'before re-lease', 'while in flight']) {
  test(`human correction ${timing} preserves the keyed grades and leaves only the open answer for AI`, async t => {
    const db = memoryDb({through:'0101'});
    t.after(() => db.sqlite.close());
    seedHistorical(db);
    seedEngineBook(db);
    const bindings = {...writer,OPENAI_ENABLED:'true',LEARN_ENGINE_REV2_ENABLED:'true'};
    const plan = await requestGoalDailyPlan(db,bindings,learner,engineBook,now);
    const [planLease] = await leaseJobs(db,client,{...input,jobId:plan.id,kinds:['plan']},'test',now,bindings);
    const planContext = JSON.parse((await readJob(db,plan.id)).context_snapshot);
    const issued = await applyResult(db,client,plan.id,planLease.leaseToken,enginePlan(planContext),false,now,undefined,undefined,[],{managedEngineIssuance:bindings.LEARN_ENGINE_REV2_ENABLED});
    assert.equal(issued.status,200,JSON.stringify(issued));
    const {lessonId} = issued.outcome.goalAssignment.delivery;
    const submission = await submitLesson(db,learner,lessonId,parseSubmission({
      clientSubmissionId:crypto.randomUUID(),draftRevision:0,
      answers:{i1:{answer:'["a"]'},i2:{answer:'2'},i3:{answer:'Chia 6 kg cho 3 thì được 2 kg mỗi túi.'}},
    }),now);
    const getAttempt = item => db.sqlite.prepare('SELECT * FROM attempts WHERE submission_id=? AND item_id=?').get(submission.id,item);
    const gradeHistory = attemptId => db.sqlite.prepare('SELECT * FROM grades WHERE attempt_id=? ORDER BY grader').all(attemptId);
    const numeric = getAttempt('i2'), open = getAttempt('i3');
    const [original] = gradeHistory(numeric.id);
    assert.equal(original.grader,'auto');
    assert.equal(original.result,'incorrect');
    assert.equal(open.status,'pending');
    const assessTime = new Date(+now + 60_000);
    db.setSqlClock(assessTime);
    await recoverAssessmentHandoff(db,{...bindings,OPENAI_API_KEY:'synthetic-local',AI_QUEUE:{send:async()=>{}}},assessTime);
    const jobId = db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(submission.id).ai_job_id;
    assert.ok(jobId);
    const lease = async date => {
      db.setSqlClock(date);
      const [job] = await leaseJobs(db,client,{...input,jobId,kinds:['assess']},'test',date);
      assert.ok(job);
      const context = JSON.parse((await readJob(db,jobId)).context_snapshot);
      assert.deepEqual(context.attempts.map(attempt=>attempt.attemptId),[open.id]);
      return {job,context,date};
    };
    let active = timing === 'before lease' ? null : await lease(assessTime);
    const correctionTime = new Date(+assessTime + 1_000);
    const dispute = await createDispute(db,{},learner,learner,numeric.id,
      {reason:'answer_correct',message:'Xin xem lại.',recheck:true},correctionTime);
    assert.equal(dispute.status,'needs_human');
    const corrected = await resolveDispute(db,learner,dispute.id,{id:'synthetic-admin',asAdmin:true},
      {decision:'set',result:'partial',score:0.5,feedback:'Đúng số, thiếu đơn vị.',note:'Đã xem lại.'},correctionTime);
    assert.equal(corrected.status,'overturned');
    const history = gradeHistory(numeric.id);
    assert.equal(history.length,2);
    const [human,preserved] = history;
    assert.equal(human.grader,'admin');
    assert.equal(human.engine_revision,2);
    assert.equal(human.result,'partial');
    assert.deepEqual({...preserved},{...original,superseded_by:human.id});
    assert.equal(getAttempt('i2').current_grade_id,human.id);
    assert.equal(getAttempt('i3').current_grade_id,null);

    if (timing === 'before lease') active = await lease(correctionTime);
    if (timing === 'before re-lease') {
      const first = active;
      active = await lease(new Date(+assessTime + 16 * 60_000));
      assert.notEqual(active.job.leaseToken,first.job.leaseToken);
      await assert.rejects(applyResult(db,client,jobId,first.job.leaseToken,
        engineAssessment(first.context,'6 kg'),false,active.date));
    }
    const result = engineAssessment(active.context,'6 kg');
    const applyTime = timing === 'while in flight' ? correctionTime : active.date;
    const apply = (body,dry=false) => applyResult(db,client,jobId,active.job.leaseToken,body,dry,applyTime);
    const mixedResult = {...result,grades:[...result.grades,{...result.grades[0],attemptId:numeric.id}]};
    assert.equal((await apply(mixedResult,true)).status,422);
    const saved = await apply(result);
    assert.equal(saved.status,200,JSON.stringify(saved));
    assert.deepEqual(saved.outcome.gradeIds,[getAttempt('i3').current_grade_id]);
    assert.equal((await apply(result)).replayed,true);
    const openGrades = gradeHistory(open.id);
    assert.equal(openGrades.length,1);
    assert.equal(openGrades[0].grader,'ai');
    assert.equal(openGrades[0].engine_revision,2);
    assert.equal(openGrades[0].result,'correct');
    assert.deepEqual(gradeHistory(numeric.id),history);
    assert.equal(getAttempt('i2').current_grade_id,human.id);
  });
}


for (const [role,sensitivity,enabled,managed,itemKinds] of [
  ['adult','normal',true,true],
  ['adult','normal',false,false],
  ['child','normal',true,false],
  ['adult','clinical',true,false],
  ['adult','normal',true,false,['short','table']],
  ['adult','normal',false,false,['short','table']],
  ['adult','normal',true,true,['short','choice']],
]) test(`ordinary daily admission follows role, notebook policy and the flag (${role}/${sensitivity}/${enabled}${itemKinds ? `/${itemKinds.join()}` : ''})`,async t=>{
  const db = memoryDb({through:'0101'});
  t.after(()=>db.sqlite.close());
  seedHistorical(db);
  seedEngineBook(db);
  db.sqlite.prepare('UPDATE learner_settings SET role=? WHERE user_id=?').run(role,learner);
  if (role === 'child') db.sqlite.prepare('INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,?)')
    .run(otherLearner,learner,otherLearner,'t');
  const framework = frameworkFor({key:'vn-gdpt-2018-toan',levelFrom:'Lớp 7'},'','','');
  db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL,sensitivity=?,framework=?,level=? WHERE id=?')
    .run(sensitivity,JSON.stringify(framework),'Lớp 7',engineBook);
  if (itemKinds) db.sqlite.prepare('UPDATE subjects SET limits=? WHERE id=?')
    .run(JSON.stringify(parseLimits({itemKinds})),engineBook);
  db.sqlite.prepare(`WITH steps(ord) AS (VALUES (1),(2),(3),(4))
    INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,skill_ids,band,status,origin,created_at,updated_at)
    SELECT 's'||ord,?,?,ord,'Đọc dữ kiện','Đọc dữ kiện',json_array(?),1,'planned','user','t','t' FROM steps`).run(learner,engineBook,engineSkill);
  const bindings = {OPENAI_ENABLED:'true',...(enabled && {LEARN_ENGINE_REV2_ENABLED:'true'})};
  const {id} = await requestDailyNotebookPlan(db,bindings,learner,engineBook,now);
  const [lease] = await leaseJobs(db,client,{...input,jobId:id,kinds:['plan']},'test',now,bindings);
  const job = await readJob(db,id);
  const context = JSON.parse(job.context_snapshot);
  assert.equal(job.assignment_protocol,0);
  assert.equal(context.subjects[0].framework.key,'vn-gdpt-2018-toan');
  assert.equal(context.subjects[0].framework.levelFrom,'Lớp 7');
  assert.deepEqual(context.managedEngineSubjectIds,managed ? [engineBook] : undefined);
  const body = enginePlan(context);
  delete body.goalAssignment;
  const lesson = body.subjects[0].primaryLesson;
  if (context.adaptive?.mode === 'review') lesson.kind = 'review';
  if (!managed) {
    delete lesson.engineRevision;
    for (const item of lesson.items.slice(0,2)) {
      item.input = 'short';
      delete item.key;
      delete item.choices;
      item.rubric = structuredClone(lesson.items[2].rubric);
    }
  }
  if (managed && itemKinds) lesson.items[2].input = 'short';
  const apply = (flag,result=body,dry=false)=>applyResult(db,client,id,lease.leaseToken,result,dry,now,undefined,undefined,[],{managedEngineIssuance:flag});
  if (managed) {
    await assert.rejects(apply(undefined),error=>error.status===409);
    assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM lesson_engine_seals').get().n,0);
  }
  let outcome;
  if (itemKinds) {
    const originals = lesson.items;
    lesson.items = Array.from({length:15},(_,index) => ({
      ...originals[index%originals.length],id:`i${index+1}`,estMinutes:3,
      prompt:`Ví dụ ${index+1}. `+originals[index%originals.length].prompt,
    }));
    lesson.estMinutes = 45;
    lesson.stages[1].itemIds = lesson.items.map(item => item.id);
    const dryRuns = [];
    const processed = await processJob({
      context:async()=>context, heartbeat:async()=>{}, fail:async(_lease,reason)=>assert.fail(reason),
      state:async()=>{
        const current = await readJob(db,id);
        return {status:current.status,outcome:current.outcome && JSON.parse(current.outcome)};
      },
      result:async(_lease,result,dry)=>{
        const response = await apply(bindings.LEARN_ENGINE_REV2_ENABLED,result,dry);
        if (dry) dryRuns.push(response.status);
        return {status:response.status,body:response};
      },
    },lease,{name:'openai',queueVision:true,async run({schema}) {
      const primary = schema.properties.subjects.items.properties.primaryLesson.anyOf.find(branch => branch.type === 'object');
      assert.equal(primary.properties.engineRevision?.const,managed ? 2 : undefined);
      assert.deepEqual(primary.properties.items.items.anyOf.map(({properties})=>
        [properties.input.const,properties.key?.properties.type.const ?? 'rubric']),
        managed ? [['short','rubric'],['choice','choice'],['short','numeric']] : [['short','rubric'],['long','rubric']]);
      return {json:body,usage:body.usage};
    }});
    assert.equal(processed.status,'succeeded',JSON.stringify(processed));
    assert.deepEqual(dryRuns,[200]);
    outcome = JSON.parse((await readJob(db,id)).outcome);
  } else {
    const saved = await apply(bindings.LEARN_ENGINE_REV2_ENABLED);
    assert.equal(saved.status,200,JSON.stringify(saved));
    outcome = saved.outcome;
  }
  const [receipt] = outcome.subjects;
  const [idSaved] = receipt.lessonIds;
  assert.equal(db.sqlite.prepare('SELECT goal_metadata_hash FROM lesson_engine_seals WHERE lesson_id=?').get(idSaved)?.goal_metadata_hash,managed ? '' : undefined);
  assert.equal((await readLessonV2(db,learner,idSaved)).items.length,itemKinds ? 15 : 3);
  if (!managed) return;
  await saveDraft(db,learner,idSaved,{revision:0,answers:{i1:{answer:'["a"]'},i2:{answer:'2 kg'},i3:{answer:'Chia 6 kg cho 3 thì được 2 kg mỗi túi.'}}},now);
  const submission = await submitLesson(db,learner,idSaved,parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:1}),now);
  assert.deepEqual(db.sqlite.prepare('SELECT g.engine_revision,g.result FROM grades g JOIN attempts a ON a.id=g.attempt_id WHERE a.submission_id=? ORDER BY a.item_id').all(submission.id)
    .map(row=>[row.engine_revision,row.result]),[[2,'correct'],[2,'correct']]);
  const backup = await createBackup(db,'test',now);
  const restored = memoryDb({through:'0101'});
  t.after(()=>restored.sqlite.close());
  restored.sqlite.exec(buildRestoreSql(backup));
  assert.equal(restored.sqlite.prepare('SELECT goal_metadata_hash FROM lesson_engine_seals WHERE lesson_id=?').get(idSaved).goal_metadata_hash,'');
  assert.deepEqual(await readLessonV2(restored,learner,idSaved),await readLessonV2(db,learner,idSaved));
});

for (const stage of ['before fetch', 'after fetch']) test(`written assessment honours a restriction ${stage}`, async t => {
  const db = memoryDb({through:'0100'});
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  seedEngineBook(db);
  const env = {...writer, DB:db, OPENAI_ENABLED:'true', OPENAI_API_KEY:'synthetic-local', LEARN_ENGINE_REV2_ENABLED:'true'};
  const {id} = await requestGoalDailyPlan(db,env,learner,engineBook,now);
  const [lease] = await leaseJobs(db,client,{...input,jobId:id,kinds:['plan']},'test',now,env);
  const context = JSON.parse((await readJob(db,id)).context_snapshot);
  const saved = await applyResult(db,client,id,lease.leaseToken,enginePlan(context),false,now,undefined,undefined,[],{managedEngineIssuance:'true'});
  const {delivery:{lessonId}} = saved.outcome.goalAssignment;
  const answer = 'Chia 6 kg cho 3 để được 2 kg mỗi túi.';
  const answers = {i1:{answer:'["a"]'}, i2:{answer:'2 kg'}, i3:{answer}};
  const submission = await submitLesson(db,learner,lessonId,parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:0,answers}),now);
  const next = new Date(+now+60_000);
  db.setSqlClock(next);
  await recoverAssessmentHandoff(db,{...env,AI_QUEUE:{send:async()=>{}}},next);
  const {ai_job_id:jobId} = db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(submission.id);
  const restrict = () => db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner);
  t.mock.timers.enable({apis:['Date'],now:next});
  if (stage === 'before fetch') {
    const prepare = db.prepare;
    db.prepare = query => {
      if (query.startsWith('UPDATE ai_jobs SET openai_calls=openai_calls+1')) restrict();
      return prepare(query);
    };
  }
  let fetched = 0;
  await consumeOpenAi({messages:[{body:{jobId},ack(){},retry(){assert.fail('Unexpected Queue retry');}}]},env,()=>'',async (_url,options)=>{
    fetched++;
    const snapshot = JSON.parse((await readJob(db,jobId)).context_snapshot);
    restrict();
    return Response.json({status:'completed',model:JSON.parse(options.body).model,
      usage:{input_tokens:10,output_tokens:20,input_tokens_details:{cached_tokens:0,cache_write_tokens:0}},
      output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(engineAssessment(snapshot,'6 kg'))}]}]});
  });
  assert.equal(fetched,stage === 'before fetch' ? 0 : 1);
  assert.equal((await readJob(db,jobId)).openai_calls,fetched);
  const attempts = db.sqlite.prepare('SELECT item_id,answer,support,attempt_no,current_grade_id FROM attempts WHERE submission_id=? ORDER BY item_id').all(submission.id);
  assert.ok(attempts[0].current_grade_id && attempts[1].current_grade_id);
  assert.deepEqual({...attempts[2]}, {item_id:'i3',answer,support:'none',attempt_no:1,current_grade_id:null});
  assert.equal((await readLessonV2(db,learner,lessonId)).draft.i3.answer,answer);
});
