import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { seedHistorical, learner, now, lesson as historicalId, writer } from './fixtures/unified-assignment.mjs';
import { engineAssessment, engineBook, engineFamilies, engineGoal, enginePackage, enginePlan, engineSkill } from './fixtures/lesson-engine.mjs';
import { gradeExactRevision2 } from '../lib/evidence/engine-revision-2.ts';
import { validateLessonPackage } from '../lib/lesson-v2/validate.ts';
import { autoGrade } from '../lib/evidence/autograde.ts';
import { requestGoalDailyPlan } from '../lib/ai-jobs/request-daily-plan.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { applyResult } from '../lib/ai-jobs/result.ts';
import { processJob } from '../lib/ai/job.mjs';
import { insertLessonV2, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { saveDraft, recordSupport } from '../lib/lesson-v2/actions.ts';
import { parseSubmission, submitLesson } from '../lib/evidence/submit.ts';
import { recoverAssessmentHandoff } from '../lib/ai-jobs/assessment-recovery.ts';
import { createBackup } from '../lib/backup-store.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';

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

const client = {id:'fixture',scopes:['jobs:plan','jobs:assess'],purposes:['daily','submission'],triggers:['scheduled','on_demand','deferred']};
const input = {capabilities:['lesson-v3','roadmap-v2','adaptive-plan','goal-assignment-v1'],max:1,runner:{name:'synthetic',version:'1',model:'fixture'}};

test('Goal primary writer seals the issue and a delayed worker grades only the submitted basis', async t => {
  const db = memoryDb({through:'0100'}), restored = memoryDb({through:'0100'});
  t.after(() => { db.sqlite.close(); restored.sqlite.close(); });
  seedHistorical(db);
  const historical = db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(historicalId);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,role,updated) VALUES(?,'adult','t')").run(learner);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ kiểm tra phiên bản','skill','active',?,'AI',1,?,'t','t')`).run(engineBook,learner,engineGoal,learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'engine','Đọc dữ kiện','active','user','t','t')`).run(engineSkill,engineBook,learner);
  db.setSqlClock(now);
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
  const bindings = {...writer,OPENAI_ENABLED:'true',LEARN_ENGINE_REV2_SUBJECTS:engineBook};
  const {id} = await requestGoalDailyPlan(db,bindings,learner,engineBook,now);
  const [lease] = await leaseJobs(db,client,{...input,jobId:id,kinds:['plan']},'test',now,bindings);
  const context = JSON.parse((await readJob(db,id)).context_snapshot);
  assert.equal(context.managedEngineSubjectId,engineBook);
  const result = enginePlan(context);
  const apply = (body,dry=false) => applyResult(db,client,id,lease.leaseToken,body,dry,now);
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
  assert.throws(()=>db.sqlite.prepare("INSERT OR REPLACE INTO lesson_engine_seals VALUES(?,'altered')").run(lessonId),/lesson_engine_seal_invalid/);
  const view = await readLessonV2(db,learner,lessonId);
  assert.equal(view.items[0].choices[0].text,result.subjects[0].primaryLesson.items[0].choices[0].text);
  assert.equal(view.items[0].key,undefined);
  assert.equal(view.items[2].rubric,undefined);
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
  const grade = engineAssessment(basis,'Không tồn tại trong bài làm');
  await assert.rejects(applyResult(db,client,assessmentId,initial.leaseToken,grade,false,delayed));
  const oldSemantics = structuredClone(grade);
  oldSemantics.usage.model='legacy';
  assert.equal((await applyResult(db,client,assessmentId,second.leaseToken,oldSemantics,true,delayed)).status,422);
  const saved = await applyResult(db,client,assessmentId,second.leaseToken,grade,false,delayed);
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal(grades().at(-1).result,'ungradable');
  assert.equal(grades().at(-1).engine_revision,2);
  assert.equal((await applyResult(db,client,assessmentId,second.leaseToken,grade,false,delayed)).replayed,true);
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
  assert.equal(JSON.parse(assessed.rubric_scores)[0].quote,'6/3 kg');
  assert.equal(grades().at(-1).result,'ungradable');
  const backup = await createBackup(db,'test',delayed);
  assert.throws(()=>buildRestoreSql({...backup,tables:{...backup.tables,lesson_engine_seals:[]}}),/invalid lesson engine seal/);
  restored.sqlite.exec(buildRestoreSql(backup));
  assert.equal(restored.sqlite.prepare('SELECT lesson_id FROM lesson_engine_seals').get().lesson_id,lessonId);
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});
