import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { buildPlanContext } from '../lib/ai-jobs/context/plan.ts';
import { adaptFromWeeklyPractice,weeklyPracticeStatement } from '../lib/ai-jobs/weekly-profile.ts';
import { enqueue } from '../lib/ai-jobs/queue.ts';
import { berlinDay } from '../lib/daily-policy.ts';
import { previousProfileWeek } from '../lib/subjects/notebook-memory-evidence.ts';
import { refreshCanonicalNotebookProfiles } from '../lib/subjects/canonical-profile-weekly.ts';
import { makeInitialNotebookProfile } from '../lib/subjects/canonical-profile.mjs';
import { updateSubject } from '../lib/subjects/service.ts';
import { isBerlinKnowledgeWeeklyTime } from '../lib/knowledge/weekly-schedule.mjs';
import { memoryDb } from './d1-adapter.mjs';
import { createRequest, parseRequest } from '../lib/requests/service.ts';
import { readJob } from '../lib/ai-jobs/lease.ts';
import { applyPreparedDaily } from '../lib/ai-jobs/result.ts';
import { learnProfilePractice, readLearnProfile, reviewLearnProfile, reviewWeeklyLearnProfile, saveLearnProfile } from '../lib/subjects/learn-profile.ts';
import { parseSubmission, readSubmission, submitLesson } from '../lib/evidence/submit.ts';
import { confirmTutorHelp } from '../lib/tutor/service.ts';
import { insertLessonV2 } from '../lib/lesson-v2/store.ts';
import { learnProfileAuthorPin, visibleLearnProfile } from '../lib/subjects/learn-profile-scope.ts';
import { createBackup } from '../lib/backup-store.ts';
import { buildRestoreSql, nonRestorableProfileTables } from '../lib/backup-contract.mjs';

const subject = 'sub_77777777777777777777';
const owner = 'synthetic-owner';
const prior = 'les_00000000000000000007';
const skill = 'sk_00000000000000000007';
const step = 'rs_fixture_1';
const commit = 'a'.repeat(40);
const env = {
  ENVIRONMENT:'local', DEPLOYMENT_ID:'learning-hub-local', APP_COMMIT:commit, OPENAI_ENABLED:'true',
  NOTEBOOK_LEARN_PROFILE_AUTHOR:`learning-hub-local:${commit}:${owner}:${subject}:fixture-a`,
  NOTEBOOK_LEARN_PROFILE_ACTIVATION: 'a'.repeat(32),
  OPENAI_API_KEY:'synthetic-no-egress',
};
const nextCommit = 'b'.repeat(40);
const nextEnv = {...env, APP_COMMIT:nextCommit, NOTEBOOK_LEARN_PROFILE_ACTIVATION:'b'.repeat(32),
  NOTEBOOK_LEARN_PROFILE_AUTHOR:env.NOTEBOOK_LEARN_PROFILE_AUTHOR.replace(commit,nextCommit)};
const rollbackEnv = {...env, NOTEBOOK_LEARN_PROFILE_ACTIVATION:'c'.repeat(32)};
const tutorOnly = new Map([['verified-only','verified'],['uncertain-only','uncertain']]);

const disable = (db, id, previous) => db.prepare(`INSERT INTO notebook_learn_activations
  (deployment_id,activation_id,previous_id) VALUES(?,?,?)`).bind(env.DEPLOYMENT_ID,id,previous).run();
const enable = (db, bindings, previous) => db.prepare(`INSERT INTO notebook_learn_activations
  (deployment_id,activation_id,previous_id,app_commit,learner_id,subject_id,epoch) VALUES(?,?,?,?,?,?,?)`)
  .bind(bindings.DEPLOYMENT_ID,bindings.NOTEBOOK_LEARN_PROFILE_ACTIVATION,previous,bindings.APP_COMMIT,owner,subject,'fixture-a').run();
const activate = async (db, bindings, previous = null) => {
  const disabledId = crypto.randomUUID().replaceAll('-','');
  await disable(db,disabledId,previous);
  await enable(db,bindings,disabledId);
  return disabledId;
};

const bundled = build({
  entryPoints:[fileURLToPath(new URL('./fixtures/learn-profile-author-worker.ts',import.meta.url))],
  bundle:true, write:false, platform:'node', format:'esm', external:['cloudflare:*'],
});

async function setup(t, mode) {
  const local = memoryDb({through:'0089'});
  const definitions = local.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  local.sqlite.close();
  const bindings = {...(mode === 'delayed-rollback' ? rollbackEnv : env), FIXTURE_MUTATION:mode};
  if (mode === 'switch-off' || mode.startsWith('ordinary-week')) delete bindings.NOTEBOOK_LEARN_PROFILE_AUTHOR;
  const unexpectedEgress = [];
  const mf = new Miniflare({modules:true, script:(await bundled).outputFiles[0].text,
    r2Buckets:{UPLOADS:'profile-author-test'}, compatibilityDate:'2026-05-15', compatibilityFlags:['nodejs_compat'],
    d1Databases:{DB:'synthetic-learn-profile-author'}, bindings, queueProducers:{AI_QUEUE:'synthetic-plans'},
    outboundService:request=>{
      unexpectedEgress.push(new URL(request.url).hostname);
      return new Response('Outbound disabled in this fixture',{status:502});
    }, queueConsumers:{'synthetic-plans':{maxBatchSize:1,maxBatchTimeout:0,maxRetries:0}}});
  t.after(async()=>{ await mf.dispose(); assert.deepEqual(unexpectedEgress,[]); });
  const db = await mf.getD1Database('DB');
  await db.batch(definitions.map(row=>db.prepare(row.sql)));
  await db.batch([
    db.prepare(`CREATE TABLE mock_provider(wire TEXT NOT NULL)`),
    db.prepare(`INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'PRIVATE_NAME','owner@example.test','learner','active',1)`).bind(owner),
    db.prepare(`INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,personal_prompt)
      VALUES(?,60,'t','adult','PRIVATE_PERSONAL_PROMPT')`).bind(owner),
    db.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,instructions,source_scope,created_by,created_at,updated_at)
      VALUES(?,?,'Đếm đồ vật','skill','active','Đếm đồ vật theo nhóm','PRIVATE_INSTRUCTIONS','supplemental',?,'t','t')`).bind(subject,owner,owner),
    db.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,description,status,origin,created_at,updated_at)
      VALUES(?,?,?,'grouping','Đếm theo nhóm','Tính tổng số đồ vật','active','user','t','t')`).bind(skill,subject,owner),
    ...Array.from({length:mode==='extend'||mode==='ordinary-week-curriculum' ? 1 : 4},(_,i)=>db.prepare(`INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,skill_ids,band,status,origin,created_at,updated_at)
      VALUES(?,?,?,?,'Đếm theo nhóm','Tính tổng',json_array(?),1,'planned','user','t','t')`).bind('rs_fixture_'+(i+1),owner,subject,i+1,skill)),
    db.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,completed_at,slot,kind,package_version)
      VALUES(?,?,?,json_object('title','PRIVATE_OLD_LESSON'),date('now','-2 days'),'t',NULL,'primary','review','3')`).bind(prior,owner,subject),
    db.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
      VALUES(?,'i1',?,?,'independent','recall','short','[]',1,1,'seed','plan','{}','t')`).bind(prior,owner,subject),
    db.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at,graded_at)
      VALUES('subm_fixture',?,?,'fixture','fixture','graded','t','t')`).bind(owner,prior),
    db.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
      VALUES('att_fixture','subm_fixture',?,?,'i1',?,'[]','recall',1,'PRIVATE_ANSWER','none','lesson','graded','grade_fixture','2026-10-10','t')`).bind(owner,prior,subject),
    db.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
      VALUES('grade_fixture','att_fixture','ai','partial',.5,'PRIVATE_FEEDBACK','t')`),
  ]);
  if (mode.startsWith('ordinary-week')) {
    const {from,through}=previousProfileWeek(mode==='ordinary-week-boundary'?'2026-03-30':berlinDay());
    if (mode !== 'ordinary-week-incomplete')
      await db.prepare("UPDATE learning_lessons SET completed_at=? WHERE id=?").bind(through,prior).run();
    await db.batch(Array.from({length:6},(_,i)=>{
      const item='i'+(i+2), date=i<3?from:through, time=date+'T09:00:00Z';
      return [
        db.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
          VALUES(?,?,?,?,'independent','recall','short','[]',1,1,'seed','plan','{}',?)`).bind(prior,item,owner,subject,time),
        db.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at,graded_at)
          VALUES(?,?,?,?,?,'graded',?,?)`).bind('sub_'+item,owner,prior,item,item,time,time),
        db.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
          VALUES(?,?,?,?,?,?,'[]','recall',1,'PRIVATE_WEEK_ANSWER','none','lesson','graded',?,?,?)`).bind('att_'+item,'sub_'+item,owner,prior,item,subject,'g_'+item,date,time),
        db.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
          VALUES(?,?,'ai',?,.5,'PRIVATE_WEEK_FEEDBACK',?)`).bind('g_'+item,'att_'+item,mode==='ordinary-week-strong'?'correct':'partial',time),
      ];
    }).flat());
  }

  if (mode.startsWith('ordinary-week')) return {db,queue:await mf.getQueueProducer('AI_QUEUE'),bindings};
  assert.equal(await visibleLearnProfile(db,env,{id:owner,role:'admin'},{id:subject,learner_id:owner}),false);
  assert.equal(await visibleLearnProfile(db,env,{id:'different-owner',role:'learner'},{id:subject,learner_id:owner}),false);
  const scope = [db,env,owner,subject];
  await assert.rejects(readLearnProfile(...scope),{status:409});
  await activate(db,env);
  const initial = await readLearnProfile(...scope);
  let enrolled = await saveLearnProfile(...scope,{...initial, optedIn:true});
  assert.equal(enrolled.authorAllowed,false);
  if (mode!=='review-only') enrolled = await saveLearnProfile(...scope,{...enrolled, authorAllowed:true});
  assert.equal(enrolled.authorAllowed,mode!=='review-only');
  const exposure = tutorOnly.get(mode);
  if (exposure) {
    await db.batch([
      db.prepare("UPDATE attempts SET tutor_evidence=?, support=?")
        .bind(exposure, exposure === 'verified' ? 'hint1' : 'none'),
      db.prepare("UPDATE grades SET result='correct', score=1 WHERE id='grade_fixture'"),
    ]);
    const reviewed = await reviewLearnProfile(...scope,{});
    assert.equal(reviewed.status,'insufficient_evidence');
    assert.deepEqual(reviewed.assessment,{scoredAttempts:0,meanPercent:null});
    assert.equal(reviewed.guidance,null);
    assert.equal(reviewed.revision,enrolled.revision);
  } else {
    assert.equal((await reviewLearnProfile(...scope,{})).status,'updated');
  }
  return {db,queue:await mf.getQueueProducer('AI_QUEUE'),bindings};
}

const beforeFetch = new Map([
  ['changed-grade', "UPDATE grades SET score=.9 WHERE id='grade_fixture';"],
  ['changed-tutor-evidence', "UPDATE attempts SET tutor_evidence='uncertain' WHERE id='att_fixture';"],
  ['assigned-step', "UPDATE learning_lessons SET roadmap_step_id='rs_fixture_1' WHERE id='les_00000000000000000007';"],
  ['changed-book', "UPDATE subjects SET revision=revision+1;"],
  ['admin-profile', "UPDATE user SET role='admin' WHERE id='synthetic-owner';"],
  ['clinical-book', "UPDATE subjects SET sensitivity='clinical';"],
  ['reinstated-epoch', "UPDATE notebook_learn_epochs SET form_nonce=lower(hex(randomblob(16)));"],
  ['activation-before-fetch', `INSERT INTO notebook_learn_activations (deployment_id,activation_id,previous_id)
    VALUES('learning-hub-local','${'d'.repeat(32)}','${env.NOTEBOOK_LEARN_PROFILE_ACTIVATION}');`],
]);
const afterFetch = new Set(['revoke','epoch','save-race','switch-off-at-save','activation-after-fetch']);
const flags = { guided:true, extend:true, 'review-only':false, 'switch-off':false, 'other-requester':false,
  'delayed-revoke':false, 'delayed-rollback':false, 'verified-only':false, 'uncertain-only':false,
  'legacy-assessment':false, 'dated-assessment':false };
for (const mode of [...Object.keys(flags), ...beforeFetch.keys(), ...afterFetch]) test('native Queue learn profile: '+mode, async t => {
  const {db,queue,bindings} = await setup(t,mode);
  if (beforeFetch.has(mode)) await db.prepare(`CREATE TRIGGER mutate_after_lease AFTER UPDATE OF context_snapshot ON ai_jobs
    WHEN json_extract(NEW.context_snapshot,'$.learnProfileReceipt') IS NOT NULL
    BEGIN ${beforeFetch.get(mode)} END`).run();
  const readPrior = () => db.prepare('SELECT * FROM learning_lessons WHERE id=?').bind(prior).first();
  const original = await readPrior();
  const input = parseRequest({subjectId:subject,mode:'learn',clientRequestId:crypto.randomUUID()});
  const request = await createRequest(db,mode==='delayed-rollback' ? env : bindings,owner,
    mode==='other-requester' ? 'different-owner' : owner,input);
  assert.equal(request.status,'in_job');
  if (mode === 'legacy-assessment' || mode === 'dated-assessment') {
    assert.match(await db.prepare('SELECT learn_profile_receipt FROM learner_requests WHERE id=?')
      .bind(request.id).first('learn_profile_receipt'),/^learn-profile:/);
    // Same aggregate and valid consent, but the guidance came from the old policy.
    const version = mode === 'legacy-assessment' ? 'independent-v1' : 'independent-v2';
    await db.prepare('UPDATE notebook_learn_guidance SET assessment=?').bind(JSON.stringify([version,1,0.5])).run();
    const profile = await readLearnProfile(db,env,owner,subject);
    assert.deepEqual(profile.assessment,{scoredAttempts:1,meanPercent:50});
    assert.equal(profile.guidance,null);
  }
  if (tutorOnly.has(mode))
    assert.equal(await db.prepare('SELECT learn_profile_receipt FROM learner_requests WHERE id=?')
      .bind(request.id).first('learn_profile_receipt'),null);
  if (mode === 'delayed-rollback' || mode === 'delayed-revoke') {
    assert.match((await db.prepare('SELECT learn_profile_receipt AS receipt FROM learner_requests WHERE id=?')
      .bind(request.id).first()).receipt,/^learn-profile:/);
    if (mode === 'delayed-rollback') {
      await activate(db,nextEnv,env.NOTEBOOK_LEARN_PROFILE_ACTIVATION);
      await activate(db,rollbackEnv,nextEnv.NOTEBOOK_LEARN_PROFILE_ACTIVATION);
    } else {
      const current = await readLearnProfile(db,env,owner,subject);
      await saveLearnProfile(db,env,owner,subject,{...current,optedIn:false,authorAllowed:false});
    }
    const scope = [db,bindings,owner,subject];
    const fresh = await readLearnProfile(...scope);
    assert.equal(fresh.authorAllowed,false);
    const review = await saveLearnProfile(...scope,{...fresh,optedIn:true});
    await saveLearnProfile(...scope,{...review,authorAllowed:true});
    await reviewLearnProfile(...scope,{});
    assert.equal((await createRequest(db,bindings,owner,owner,input)).id,request.id);
  }
  const {job_id:jobId} = await db.prepare('SELECT job_id FROM learner_requests WHERE id=?').bind(request.id).first();
  await queue.send({jobId});
  let job;
  for (let attempt=0;attempt<240;attempt++) {
    job = await readJob(db,jobId);
    if (['succeeded','failed','cancelled'].includes(job.status)) break;
    await delay(50);
  }
  const wireRows = async () => (await db.prepare('SELECT wire FROM mock_provider').all()).results;
  const rows = await wireRows();
  assert.ok(job.context_snapshot, JSON.stringify({status:job.status,error:job.error}));
  const snapshot = JSON.parse(job.context_snapshot);
  assert.equal(snapshot.adaptive.step.id,step);
  if (beforeFetch.has(mode) || afterFetch.has(mode)) {
    assert.equal(job.status,'failed',job.error);
    assert.ok(snapshot.learnProfileReceipt);
    assert.equal(rows.length,beforeFetch.has(mode)?0:1);
    assert.equal(await db.prepare('SELECT id FROM learning_lessons WHERE origin_job_id=?').bind(jobId).first(),null);
  } else {
    assert.equal(job.status,'succeeded',JSON.stringify({error:job.error,outcome:job.outcome,calls:rows.length}));
    assert.equal(rows.length,1);
    assert.equal(Boolean(snapshot.learnProfileReceipt),flags[mode]);
    const lessonId = JSON.parse(job.outcome).extraLessonIds[0];
    const lesson = await db.prepare('SELECT payload,roadmap_step_id,step_role FROM learning_lessons WHERE id=?').bind(lessonId).first();
    assert.equal(lesson.roadmap_step_id,step);
    assert.equal(lesson.step_role,'intro');
    assert.equal(JSON.parse(lesson.payload).items[0].prompt.startsWith('Đọc ví dụ'),flags[mode]);
    assert.deepEqual(JSON.parse(lesson.payload).sources,[]);
    await queue.send({jobId});
    await delay(250);
    assert.equal((await wireRows()).length,1);
    assert.deepEqual(JSON.parse((await readJob(db,jobId)).outcome).extraLessonIds,[lessonId]);
  }
  for (const {wire} of rows) {
    const input = JSON.parse(wire).input;
    assert.doesNotMatch(wire,/PRIVATE_(NAME|ANSWER|FEEDBACK)|learnProfileReceipt|profile-v[23]:|fixture-a|learn-profile:/);
    if (snapshot.learnProfileReceipt) assert.doesNotMatch(input,/les_00000000000000000007|PRIVATE_|"gradingQuality14d"|"learnerReflections"|"studyMinutes14d"/);
  }
  assert.deepEqual(await readPrior(),mode==='assigned-step' ? {...original,roadmap_step_id:step} : original);
  if (mode==='save-race') assert.equal(await db.prepare("SELECT revision FROM roadmap_steps WHERE id=?").bind(step).first('revision'),2);
  const expectedGrade = tutorOnly.has(mode) ? 1 : mode === 'changed-grade' ? .9 : .5;
  assert.equal(await db.prepare('SELECT score FROM grades').first('score'),expectedGrade);
  if (mode==='extend') assert.equal(await db.prepare("SELECT count(*) n FROM roadmap_steps WHERE origin_job_id=?").bind(jobId).first('n'),3);
  assert.deepEqual(await db.prepare('SELECT source_scope,source_scope_review_pending FROM subjects').first(),
    {source_scope:'supplemental',source_scope_review_pending:0});
});

test('mixed submission and replay preserve grades while manual and weekly review use independent first attempts', async t => {
  const {db} = await setup(t,'uncertain-only');
  const scope = [db,{...env,NOTEBOOK_LEARN_PROFILE_WEEKLY:'1'},owner,subject];
  const optedIn = await readLearnProfile(...scope);
  const enrolled = await saveLearnProfile(...scope,{...optedIn,weekly:true});
  const now = new Date('2026-12-13T04:00:00Z');
  const weekly = () => reviewWeeklyLearnProfile(db,scope[1],now);
  assert.equal((await weekly()).status,'insufficient_evidence');
  assert.deepEqual(await readLearnProfile(...scope),enrolled);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM notebook_learn_guidance').first('n'),0);

  const lesson = JSON.parse(readFileSync(new URL('../fixtures/contracts/lesson-v2/deutsch-modalverb.json',import.meta.url),'utf8'));
  const textItem = lesson.items[1];
  lesson.kind = 'exploration';
  lesson.items = [lesson.items[0],textItem,{...textItem,id:'i6'},{...textItem,id:'i7'},{...textItem,id:'i8'}];
  lesson.stages = [{stage:'independent',itemIds:lesson.items.map(item => item.id)}];
  const lessonId = await insertLessonV2(db,{learnerId:owner,subjectId:subject,day:'2026-12-12',lesson});
  await db.batch([
    ...[['i2','verified',1],['i6','uncertain',0],['i8','verified',1]].map(([itemId,evidence,delivered]) =>
      db.prepare(`INSERT INTO tutor_turns(id,lesson_id,item_id,learner_id,question,answer,status,created_at,
        after_attempt_id,help_delivered,evidence) VALUES(?,?,?,?,'Question','Reply','answered','t','',?,?)`)
        .bind('turn_'+itemId,lessonId,itemId,owner,delivered,evidence)),
    db.prepare(`UPDATE learning_lessons SET support='{"i7":"hint1"}' WHERE id=?`).bind(lessonId),
  ]);
  // Two identical verified clues, but only i2 was explicitly acknowledged.
  const receipt = await confirmTutorHelp(db,owner,lessonId,'turn_i2');
  assert.ok(receipt.confirmed_at);
  const input = (draftRevision, answers) => parseSubmission({clientSubmissionId:crypto.randomUUID(),
    draftRevision,itemIds:Object.keys(answers),answers:Object.fromEntries(Object.entries(answers).map(([id,answer]) => [id,{answer}]))});
  const mixed = input(0,{i1:'a',i2:textItem.solution,i6:textItem.solution,i7:textItem.solution,i8:textItem.solution});
  const post = data => submitLesson(db,owner,lessonId,data,now);
  const submitted = await post(mixed);
  const scores = rows => Object.fromEntries(rows.map(row => [row.item_id,[row.score,row.support,row.tutor_evidence]]));
  assert.deepEqual(scores(submitted.attempts),{i1:[0,'none','none'],i2:[1,'hint1','none'],
    i6:[1,'none','none'],i7:[1,'hint1','none'],i8:[1,'none','none']});
  assert.deepEqual(await confirmTutorHelp(db,owner,lessonId,'turn_i2'),receipt);
  await assert.rejects(confirmTutorHelp(db,owner,lessonId,'turn_i8'),{status:409});
  assert.equal(await db.prepare("SELECT confirmed_at FROM tutor_turns WHERE id='turn_i8'").first('confirmed_at'),null);
  const independent = {scoredAttempts:3,meanPercent:67};
  assert.deepEqual((await readLearnProfile(...scope)).assessment,independent);
  const retried = await post(input(submitted.draftRevision,{i1:'b'}));
  assert.deepEqual(retried.attempts.map(row => [row.attempt_no,row.score]),[[2,1]]);
  const replay = await post(mixed);
  assert.equal(replay.replayed,true);
  assert.equal(replay.id,submitted.id);
  assert.deepEqual(replay.attempts,submitted.attempts);
  assert.deepEqual((await readSubmission(db,owner,submitted.id)).attempts,submitted.attempts);

  const first = submitted.attempts.find(row => row.item_id === 'i1');
  await db.batch([
    db.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
      VALUES('replacement',?,'admin','correct',1,'Reviewed','2026-12-14')`).bind(first.id),
    db.prepare("UPDATE attempts SET current_grade_id='replacement' WHERE id=?").bind(first.id),
  ]);
  const readEvidence = async () => (await Promise.all(['attempts','grades','tutor_turns'].map(async table =>
    (await db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).results)));
  const saved = await readEvidence();
  const updated = await weekly();
  assert.equal(updated.status,'updated');
  assert.deepEqual(updated.assessment,independent);
  assert.equal(updated.guidance.practice,learnProfilePractice.guided);
  assert.equal((await weekly()).status,'current');
  assert.equal((await reviewLearnProfile(...scope,{expectedRevision:updated.revision-1,
    expectedEpoch:updated.epoch,expectedFormKey:updated.formKey})).status,'current');
  assert.deepEqual(await readEvidence(),saved);
  assert.equal((await readSubmission(db,owner,submitted.id)).attempts.find(row => row.id === first.id).score,1);
});

test('pre-revocation backup restores evidence and rights without reinstating consent or old forms', async t => {
  const {db} = await setup(t,'guided');
  const weeklyEnv = {...env, NOTEBOOK_LEARN_PROFILE_WEEKLY:'1'};
  const scope = [db,weeklyEnv,owner,subject];
  const enrolled = await saveLearnProfile(...scope,{...await readLearnProfile(...scope), weekly:true});
  const form = await reviewLearnProfile(...scope,{});
  assert.equal(form.authorAllowed,true);
  assert.ok(form.guidance);
  const request = await createRequest(db,env,owner,owner,
    parseRequest({subjectId:subject,mode:'learn',clientRequestId:crypto.randomUUID()}));
  const admission = await db.prepare('SELECT learn_profile_receipt FROM learner_requests WHERE id=?').bind(request.id).first();
  assert.match(admission.learn_profile_receipt,/^learn-profile:/);
  await db.prepare("UPDATE subjects SET source_scope='notebook',source_scope_review_pending=1").run();

  const backup = await createBackup(db,owner);
  assert.equal(Object.hasOwn(backup.tables.learner_requests[0],'learn_profile_receipt'),false);
  backup.tables.learner_requests[0].learn_profile_receipt = admission.learn_profile_receipt;
  for (const table of nonRestorableProfileTables) {
    assert.deepEqual(backup.tables[table],[]);
    // Older exporters recorded live approvals. Simulate such a snapshot while
    // using the current consent format, so restore cannot rely on its version.
    backup.tables[table] = (await db.prepare(`SELECT * FROM ${table}`).all()).results;
    assert.ok(backup.tables[table].length>0);
  }
  const revoked = await saveLearnProfile(...scope,{...form, optedIn:false, weekly:false, authorAllowed:false});
  assert.equal(revoked.authorAllowed,false);
  assert.equal(revoked.guidance,null);
  assert.equal(enrolled.weekly,true);

  const restore = () => {
    const restored = memoryDb({through:'0089'});
    t.after(() => restored.sqlite.close());
    restored.sqlite.prepare(`INSERT INTO user(id,name,email,role,status,updated_at)
      VALUES(?,'Demo','owner@example.test','learner','active',1)`).run(owner);
    restored.sqlite.exec(buildRestoreSql(backup));
    return restored;
  };
  const restored = restore();
  for (const table of nonRestorableProfileTables)
    assert.equal(restored.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,0);
  assert.equal(restored.sqlite.prepare('SELECT learn_profile_receipt FROM learner_requests').get().learn_profile_receipt,null);
  for (const table of ['learning_lessons','lesson_items','attempts','submissions','grades']) {
    const {results} = await restored.prepare(`SELECT * FROM ${table}`).all();
    assert.deepEqual(results.map(row => ({...row})),backup.tables[table]);
  }
  assert.deepEqual({...await restored.prepare('SELECT source_scope,source_scope_review_pending FROM subjects').first()},
    {source_scope:'notebook',source_scope_review_pending:1});
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);

  const restoredScope = [restored,weeklyEnv,owner,subject];
  await reviewWeeklyLearnProfile(restored,weeklyEnv,new Date('2026-12-13T04:00:00Z'));
  await assert.rejects(readLearnProfile(...restoredScope),{status:409});
  const restoredEnv = {...weeklyEnv,NOTEBOOK_LEARN_PROFILE_ACTIVATION:'e'.repeat(32)};
  restoredScope[1] = restoredEnv;
  await activate(restored,restoredEnv);
  const fresh = await readLearnProfile(...restoredScope);
  assert.equal(fresh.epoch,form.epoch);
  assert.equal(fresh.revision,form.revision);
  assert.notEqual(fresh.formKey,form.formKey);
  assert.equal(fresh.optedIn,false);
  assert.equal(fresh.weekly,false);
  assert.equal(fresh.authorAllowed,false);
  assert.equal(fresh.guidance,null);
  assert.deepEqual(fresh.assessment,form.assessment);
  await assert.rejects(saveLearnProfile(...restoredScope,form),{status:409});
  await assert.rejects(saveLearnProfile(...restoredScope,{...fresh, optedIn:true, authorAllowed:true}),{status:400});
  await assert.rejects(reviewLearnProfile(...restoredScope,{
    expectedRevision:form.revision, expectedEpoch:form.epoch, expectedFormKey:form.formKey,
  }),{status:409});

  const review = await saveLearnProfile(...restoredScope,{...fresh, optedIn:true});
  assert.equal(review.authorAllowed,false);
  assert.equal(review.weekly,false);
  const allowed = await saveLearnProfile(...restoredScope,{...review, authorAllowed:true});
  assert.equal(allowed.authorAllowed,true);
  assert.equal(allowed.guidance,null);
  assert.equal((await reviewLearnProfile(...restoredScope,{})).status,'updated');
  const restoredAgainDb = restore();
  await activate(restoredAgainDb,restoredEnv);
  const restoredAgain = await readLearnProfile(restoredAgainDb,restoredEnv,owner,subject);
  assert.notEqual(restoredAgain.formKey,fresh.formKey);
  assert.equal(restoredAgain.authorAllowed,false);
});

test('same epoch A → B → A requires a fresh activation and fresh owner consent', async t => {
  const {db} = await setup(t,'guided');
  const read = bindings => readLearnProfile(db,bindings,owner,subject);
  const old = await read(env);
  assert.equal(old.authorAllowed,true);
  assert.ok(old.guidance);
  // Neither a second active head nor an append from a stale head can win.
  await assert.rejects(enable(db,nextEnv,env.NOTEBOOK_LEARN_PROFILE_ACTIVATION),/current inactive/);
  await assert.rejects(disable(db,'f'.repeat(32),null),/current inactive/);
  const stoppedB = await activate(db,nextEnv,env.NOTEBOOK_LEARN_PROFILE_ACTIVATION);
  await assert.rejects(read(env),{status:409});
  const next = await read(nextEnv);
  assert.equal(next.revision,old.revision);
  assert.equal(next.epoch,old.epoch);
  assert.equal(next.authorAllowed,false);
  assert.equal(next.guidance,null);
  await assert.rejects(saveLearnProfile(db,nextEnv,owner,subject,old),{status:409});
  await saveLearnProfile(db,nextEnv,owner,subject,{...next,optedIn:false,authorAllowed:false});
  const stoppedA = await activate(db,rollbackEnv,nextEnv.NOTEBOOK_LEARN_PROFILE_ACTIVATION);
  await assert.rejects(enable(db,env,stoppedA),/already used/);
  await assert.rejects(disable(db,stoppedB,nextEnv.NOTEBOOK_LEARN_PROFILE_ACTIVATION),/already used/);
  await assert.rejects(read(env),{status:409});
  const rolledBack = await read(rollbackEnv);
  assert.equal(rolledBack.epoch,old.epoch);
  assert.equal(rolledBack.revision,old.revision);
  assert.notEqual(rolledBack.formKey,old.formKey);
  assert.equal(rolledBack.optedIn,false);
  assert.equal(rolledBack.authorAllowed,false);
  assert.equal(rolledBack.guidance,null);
  const scope = [db,rollbackEnv,owner,subject];
  await assert.rejects(saveLearnProfile(...scope,old),{status:409});
  await assert.rejects(reviewLearnProfile(...scope,{
    expectedRevision:old.revision, expectedEpoch:old.epoch, expectedFormKey:old.formKey,
  }),{status:409});
  await assert.rejects(saveLearnProfile(...scope,{...rolledBack,optedIn:true,authorAllowed:true}),{status:400});
});

test('populated upgrade retains old rows while making pre-activation grants inert', async t => {
  const {db} = await setup(t,'guided');
  const {sqlite, ...dest} = memoryDb({through:'0088'});
  t.after(() => sqlite.close());
  for (const name of ['user','learner_settings','subjects','skills','roadmap_steps','notebook_learn_epochs',
    'notebook_learn_profiles','notebook_learn_guidance']) {
    for (const row of (await db.prepare('SELECT * FROM '+name).all()).results) {
      delete row.form_nonce;
      sqlite.prepare(`INSERT INTO ${name}(${Object.keys(row)}) VALUES (${Object.keys(row).map(()=>'?')})`).run(...Object.values(row));
    }
  }
  const rows = table => sqlite.prepare('SELECT * FROM '+table).all();
  const profiles = rows('notebook_learn_profiles');
  const guidance = rows('notebook_learn_guidance');
  sqlite.exec((await import('node:fs')).readFileSync(new URL('../drizzle/0089_learn_profile_consent_boundary.sql',import.meta.url),'utf8'));
  assert.deepEqual(rows('notebook_learn_profiles'),profiles);
  assert.deepEqual(rows('notebook_learn_guidance'),guidance);
  assert.equal(rows('notebook_learn_epochs')[0].form_nonce.length,32);
  assert.deepEqual(rows('notebook_learn_activations'),[]);
  await assert.rejects(readLearnProfile(dest,env,owner,subject),{status:409});
  await activate(dest,rollbackEnv);
  const state = await readLearnProfile(dest,rollbackEnv,owner,subject);
  assert.equal(state.optedIn,false);
  assert.equal(state.authorAllowed,false);
  assert.equal(state.guidance,null);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('author pin requires the actual deployment and commit', () => {
  assert.ok(learnProfileAuthorPin(env));
  for (const environment of ['staging','production']) {
    const deployment = 'learning-hub-'+environment;
    assert.ok(learnProfileAuthorPin({...env,ENVIRONMENT:environment,DEPLOYMENT_ID:deployment,
      NOTEBOOK_LEARN_PROFILE_AUTHOR:env.NOTEBOOK_LEARN_PROFILE_AUTHOR.replace('learning-hub-local',deployment)}));
  }
  for (const overrides of [{APP_COMMIT:'b'.repeat(40)}, {ENVIRONMENT:'production'}, {DEPLOYMENT_ID:'learning-hub-production'},
    {OPENAI_ENABLED:'false'}, {NOTEBOOK_LEARN_PROFILE_AUTHOR:undefined}, {NOTEBOOK_LEARN_PROFILE_ACTIVATION:undefined}])
    assert.equal(learnProfileAuthorPin({...env,...overrides}),null);
});

test('manual deployment exposes controls only, preserves prior grants and requires a fresh owner decision', async t => {
  const {db} = await setup(t,'guided');
  const priorState = await readLearnProfile(db,env,owner,subject);
  const manual = {...rollbackEnv, NOTEBOOK_LEARN_PROFILE_MANUAL:env.NOTEBOOK_LEARN_PROFILE_AUTHOR,
    NOTEBOOK_LEARN_PROFILE_AUTHOR:undefined, NOTEBOOK_LEARN_PROFILE_WEEKLY:'1'};
  const scope = [db,manual,owner,subject];
  const visible = (bindings, role='learner') =>
    visibleLearnProfile(db,bindings,{id:owner,role},{id:subject,learner_id:owner});
  assert.equal(await visible(manual),false);
  await activate(db,manual,env.NOTEBOOK_LEARN_PROFILE_ACTIVATION);
  assert.equal(await visible(manual),true);
  assert.equal(await visible({...manual, OPENAI_ENABLED:'false'}),true);
  assert.equal(await visible({...manual, APP_COMMIT:nextCommit}),false);
  assert.equal(await visible({...manual, NOTEBOOK_LEARN_PROFILE_AUTHOR:env.NOTEBOOK_LEARN_PROFILE_AUTHOR}),false);
  assert.equal(await visible(manual,'admin'),false);
  assert.equal(learnProfileAuthorPin(manual),null);
  const history = () => Promise.all(['subjects','roadmap_steps','notebook_learn_epochs','notebook_learn_profiles',
    'notebook_learn_guidance','grades','attempts','learning_lessons'].map(async name =>
    (await db.prepare('SELECT * FROM '+name+' ORDER BY rowid').all()).results));
  const before = await history();
  const off = await readLearnProfile(...scope);
  assert.deepEqual([off.optedIn,off.authorAvailable,off.authorAllowed,off.weeklyAvailable,off.weekly],
    [false,false,false,false,false]);
  assert.deepEqual([off.assessment.scoredAttempts,off.stepTitle,off.guidance],[0,null,null]);
  assert.equal((await reviewLearnProfile(...scope,{})).status,'disabled');
  await assert.rejects(saveLearnProfile(...scope,priorState),{status:409});
  await assert.rejects(reviewLearnProfile(...scope,{expectedFormKey:priorState.formKey}),{status:409});
  await assert.rejects(saveLearnProfile(...scope,{...off,optedIn:true,weekly:true}),{status:400});
  await assert.rejects(saveLearnProfile(...scope,{...off,optedIn:true,authorAllowed:true}),{status:400});
  assert.deepEqual(await history(),before);
  const on = await saveLearnProfile(...scope,{...off,optedIn:true});
  assert.equal(on.assessment.meanPercent,50);
  assert.equal(on.guidance,null);
  assert.equal(await reviewWeeklyLearnProfile(db,manual,new Date('2026-12-13T04:10:00Z')),undefined);
  await assert.rejects(saveLearnProfile(...scope,{...on,authorAllowed:true}),{status:400});
  const update = await reviewLearnProfile(...scope,{expectedRevision:on.revision,expectedFormKey:on.formKey});
  assert.equal(update.status,'updated');
  assert.equal((await reviewLearnProfile(...scope,{})).status,'current');
  assert.deepEqual((await history()).slice(5),before.slice(5));
  const withdrawn = await saveLearnProfile(...scope,{...update,optedIn:false});
  assert.equal(withdrawn.guidance,null);
  assert.equal(withdrawn.assessment.scoredAttempts,0);
  await disable(db,'f'.repeat(32),manual.NOTEBOOK_LEARN_PROFILE_ACTIVATION);
  assert.equal(await visible(manual),false);
  await assert.rejects(saveLearnProfile(...scope,{...withdrawn,optedIn:true}),{status:409});
});

for (const mode of ['ordinary-week-eligible','ordinary-week-daily','ordinary-week-curriculum','ordinary-week-custom','ordinary-week-incomplete',
  'ordinary-week-strong','ordinary-week-null-scope','ordinary-week-guardian','ordinary-week-before','ordinary-week-edit-before','ordinary-week-after']) test('weekly practice via ordinary Queue: '+mode,async t=>{
  const {db,queue,bindings}=await setup(t,mode);
  const old=await db.prepare("SELECT payload,completed_at FROM learning_lessons WHERE id=?").bind(prior).first();
  const noCall=mode==='ordinary-week-before'||mode==='ordinary-week-edit-before';
  if (noCall)
    await db.prepare(`CREATE TRIGGER mutate_week_proof AFTER UPDATE OF context_snapshot ON ai_jobs
      WHEN json_extract(NEW.context_snapshot,'$.weeklyPracticeProof') IS NOT NULL
      BEGIN ${mode==='ordinary-week-edit-before'
        ? "UPDATE subjects SET goal='Ý định học mới',revision=revision+1;"
        : "UPDATE grades SET result='incorrect' WHERE id='g_i2';"} END`).run();
  if (mode==='ordinary-week-null-scope') await db.prepare('UPDATE subjects SET source_scope=NULL').run();
  if (mode==='ordinary-week-guardian') {
    await db.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES('guardian','Demo','guardian@example.test','guardian','active',1)").run();
    await db.prepare("INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES('guardian',?,'admin','t')").bind(owner).run();
  }
  const daily=mode==='ordinary-week-daily'||mode==='ordinary-week-curriculum';
  if (daily) await db.prepare("UPDATE learning_lessons SET slot='extra' WHERE id=?").bind(prior).run();
  let jobId;
  if (daily) {
    ({id:jobId}=await enqueue(db,bindings,{kind:'plan',purpose:'daily',learnerId:owner,subjectId:subject}));
  } else {
    const input=parseRequest({subjectId:subject,mode:mode==='ordinary-week-custom'?'personal':'learn',clientRequestId:crypto.randomUUID(),
      ...(mode==='ordinary-week-custom'?{note:'Dùng câu hỏi về quả táo'}:{})});
    const request=await createRequest(db,bindings,owner,owner,input);
    ({job_id:jobId}=await db.prepare("SELECT job_id FROM learner_requests WHERE id=?").bind(request.id).first());
  }
  assert.ok(jobId);
  await queue.send({jobId});
  let job;
  for(let i=0;i<160;i++){
    job=await readJob(db,jobId);
    if(['succeeded','failed'].includes(job.status)||noCall&&job.status==='queued'&&job.lease_count>0)break;
    await delay(50);
  }
  const snapshot=JSON.parse(job.context_snapshot);
  const {results:wires}=await db.prepare("SELECT wire FROM mock_provider").all();
  const scaffold=['ordinary-week-eligible','ordinary-week-daily','ordinary-week-curriculum','ordinary-week-before','ordinary-week-edit-before','ordinary-week-after'].includes(mode);
  assert.equal(snapshot.adaptive.needsScaffold,scaffold);
  assert.equal(Boolean(snapshot.weeklyPracticeProof),scaffold);
  assert.equal(Boolean(snapshot.learnProfileReceipt),false);
  const stale=noCall||mode==='ordinary-week-after';
  assert.equal(job.status,noCall?'queued':stale?'failed':'succeeded',job.error);
  if(noCall)assert.equal(job.lease_token_sha256,null,'unspent stale lease is cleared for a retry');
  assert.equal(wires.length,noCall?0:1);
  for(const {wire} of wires){
    const outbound=JSON.parse(wire);
    const input=JSON.parse(outbound.input.split('<context>\n')[1].split('\n</context>')[0]);
    assert.equal(input.adaptive.needsScaffold,scaffold);
    assert.equal(input.subjects[0].goal,'Đếm đồ vật theo nhóm');
    assert.doesNotMatch(wire,/weeklyPracticeProof|memory-review-v1|PRIVATE_WEEK_(ANSWER|FEEDBACK)/);
  }
  const created=await db.prepare("SELECT payload,roadmap_step_id FROM learning_lessons WHERE origin_job_id=?").bind(jobId).first();
  if(stale)assert.equal(created,null);
  else {
    assert.equal(created.roadmap_step_id,mode==='ordinary-week-custom'?null:step);
    assert.equal(JSON.parse(created.payload).items[0].prompt.startsWith('Đọc ví dụ'),scaffold);
  }
  assert.deepEqual(await db.prepare("SELECT payload,completed_at FROM learning_lessons WHERE id=?").bind(prior).first(),old);
  assert.equal(await db.prepare("SELECT goal FROM subjects WHERE id=?").bind(subject).first('goal'),
    mode==='ordinary-week-edit-before'?'Ý định học mới':'Đếm đồ vật theo nhóm');
  if (mode==='ordinary-week-curriculum'){
    assert.equal(snapshot.adaptive.roadmapTask,'extend');
    const {results}=await db.prepare("SELECT objective FROM roadmap_steps WHERE origin_job_id=?").bind(jobId).all();
    assert.equal(results.length,3);
    assert.ok(results.every(row=>row.objective==='Tập đếm sau một ví dụ có hướng dẫn.'));
  }
});

test('Workerd closes the target Berlin week before using weekly practice at context, reservation or save',async t=>{
  const {db,bindings}=await setup(t,'ordinary-week-boundary');
  await db.prepare("UPDATE learning_lessons SET slot='extra' WHERE id=?").bind(prior).run();
  const after=new Date('2026-03-29T22:01:00Z'); // Mon 00:01 Berlin after DST
  const before=new Date('2026-03-29T21:59:00Z'); // Sun 23:59 Berlin
  const {id}=await enqueue(db,bindings,{kind:'plan',purpose:'daily',learnerId:owner,subjectId:subject},after);
  const job=await readJob(db,id);
  const context=await buildPlanContext(db,job,'local',true);
  assert.equal(context.adaptive.needsScaffold,false);
  assert.equal(job.learning_day,'2026-03-30');
  assert.equal((await adaptFromWeeklyPractice(db,job,context,before)).weeklyPracticeProof,undefined);
  const adapted=await adaptFromWeeklyPractice(db,job,context,after);
  assert.equal(adapted.adaptive.needsScaffold,true);
  await db.prepare('UPDATE ai_jobs SET context_snapshot=?,context_hash=?,apply_token=? WHERE id=?')
    .bind(JSON.stringify(adapted),adapted.contextHash,'apply-fixture',id).run();
  const pinned=await readJob(db,id);
  for (const apply of [undefined,'apply-fixture']) {
    const early=weeklyPracticeStatement(db,pinned,'early',before,apply);
    await assert.rejects(db.batch([early.guard,early.cleanup]),/CHECK constraint failed/);
    const current=weeklyPracticeStatement(db,pinned,'current',after,apply);
    assert.equal((await db.batch([current.guard,current.cleanup]))[0].meta.changes,1);
  }
  const incompatible=[{...adapted,weeklyPracticeProof:{...adapted.weeklyPracticeProof,policy:'finalized-weekly-practice-v2'}},
    {...adapted,adaptive:{...adapted.adaptive,listening:{min:1,max:2}}}];
  for (const [i,snapshot] of incompatible.entries()) {
    await db.prepare('UPDATE ai_jobs SET context_snapshot=? WHERE id=?').bind(JSON.stringify(snapshot),id).run();
    const stale=await readJob(db,id);
    for(const apply of [undefined,'apply-fixture']){
      const blocked=weeklyPracticeStatement(db,stale,'incompatible-'+i,after,apply);
      await assert.rejects(db.batch([blocked.guard,blocked.cleanup]),/CHECK constraint failed/);
    }
    const blockedStore=weeklyPracticeStatement(db,pinned,'incompatible-stored-'+i,after,'apply-fixture');
    await assert.rejects(db.batch([blockedStore.guard,blockedStore.cleanup]),/CHECK constraint failed/);
  }
  await db.prepare('UPDATE ai_jobs SET context_snapshot=? WHERE id=?').bind(JSON.stringify(adapted),id).run();
  await db.prepare('UPDATE subjects SET source_scope=NULL WHERE id=?').bind(subject).run();
  assert.equal((await adaptFromWeeklyPractice(db,job,context,after)).weeklyPracticeProof,undefined);
  const guard=weeklyPracticeStatement(db,pinned,'null',after,'apply-fixture');
  await assert.rejects(db.batch([guard.guard,guard.cleanup]),/CHECK constraint failed/);
});

test('old frozen weekly proof: native Queue rebuilds unspent work, never retries a charge, and prepared daily cannot save',async t=>{
  const {db,bindings,queue}=await setup(t,'ordinary-week-legacy-frozen');
  const created=id=>db.prepare("SELECT COUNT(*) AS n FROM learning_lessons WHERE origin_job_id=?").bind(id).first('n');
  const wireCount=()=>db.prepare("SELECT COUNT(*) AS n FROM mock_provider").first('n');
  const wait=async(id,predicate)=>{
    for(let i=0;i<80;i++){
      const row=await readJob(db,id);
      if(predicate(row))return row;
      await delay(50);
    }
    assert.fail('native Queue did not settle');
  };
  const makeLegacy=async(id,calls,applyContext=null,staleAudio=false)=>{
    const snapshot={
      ...(applyContext??{subjects:[{revision:0}]}),
      adaptive:{...applyContext?.adaptive,needsScaffold:true,...(staleAudio ? {listening:{min:1,max:2}} : {})},
      weeklyPracticeProof:{evidence:'[]',...(staleAudio?{policy:'finalized-weekly-practice-v3'}:{})},
    };
    await db.prepare(`UPDATE ai_jobs SET status='leased',lease_client_id='openai-staging',lease_token_sha256=?,
      lease_expires_at=?,lease_count=1,context_hash=?,context_snapshot=?,openai_calls=? WHERE id=?`)
      .bind('a'.repeat(64),new Date(Date.now()+3600_000).toISOString(),
        applyContext?.contextHash??'legacy-weekly-hash',JSON.stringify(snapshot),calls,id).run();
  };
  for (const [calls,staleAudio] of [[1,true],[1,false],[0,false]]) {
    const input=parseRequest({subjectId:subject,mode:'learn',clientRequestId:crypto.randomUUID()});
    const request=await createRequest(db,bindings,owner,owner,input);
    const id=await db.prepare("SELECT job_id FROM learner_requests WHERE id=?").bind(request.id).first('job_id');
    await makeLegacy(id,calls,null,staleAudio);
    await queue.send({jobId:id});
    const retired=await wait(id,row=>row.lease_token_sha256===null);
    assert.equal(retired.status,calls?'failed':'queued');
    assert.equal(await db.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').bind(id).first('speech_calls'),0);
    assert.equal(await wireCount(),0);
    assert.equal(await created(id),0);
    if(!calls){
      assert.equal(retired.context_snapshot,null);
      await queue.send({jobId:id});
      const retried=await wait(id,row=>['succeeded','failed'].includes(row.status));
      assert.equal(retried.status,'succeeded',retried.error);
      assert.equal(JSON.parse(retried.context_snapshot).weeklyPracticeProof.policy,'finalized-weekly-practice-v3');
      assert.equal(await created(id),1);
      assert.equal(await wireCount(),1);
    }
  }
  const now=new Date();
  await db.prepare("UPDATE learning_lessons SET slot='extra' WHERE id=?").bind(prior).run();
  const {id}=await enqueue(db,bindings,{kind:'plan',purpose:'daily',learnerId:owner,subjectId:subject},now);
  const ordinaryContext=await buildPlanContext(db,await readJob(db,id),'local',true);
  await makeLegacy(id,1,ordinaryContext);
  await db.prepare("INSERT INTO prepared_daily_plans(job_id,result,result_hash,created_at) VALUES(?,'{}','legacy-prepared',?)")
    .bind(id,now.toISOString()).run();
  assert.equal((await applyPreparedDaily(db,now)).failed,0);
  assert.equal(await created(id),0);
  assert.equal(await wireCount(),1);
  assert.equal(await db.prepare("SELECT 1 FROM prepared_daily_plans WHERE job_id=?").bind(id).first(),null);
  const retired=await readJob(db,id);
  assert.equal(retired.status,'failed');
  assert.equal(JSON.parse(retired.outcome).reason,'daily_context_changed');
});

test('offline profile A/B: persisted lesson from real Queue, prospective note and teaching proof are separate',async t=>{
  // The actual Queue uses today. Pick its last closed week and its Sunday
  // review slot; inject the clock only into the local canonical-note updater.
  const {through}=previousProfileWeek(berlinDay());
  const sunday=new Date(through+'T00:00:00Z');
  sunday.setUTCDate(sunday.getUTCDate()+7);
  const reviewSlot=[2,3].map(h=>new Date(sunday.getTime()+(h*60+10)*60_000))
    .find(stamp=>isBerlinKnowledgeWeeklyTime(stamp));
  assert.ok(reviewSlot);
  const goal='Đếm đồ vật theo nhóm', topic='fixture-math-counting', personal={sql:'1=1',params:[]};
  const manual='MANUAL_PRIVATE_EDIT_CANARY';
  async function seedMixed(db){
    // Six otherwise creditable-but-low outcomes: 2 genuine, 4 open disputes.
    // Two additional real submissions used a hint; they cannot qualify anywhere.
    for(const n of [4,5,6,7])
      await db.prepare(`INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,status,created_at)
        SELECT ?,a.id,a.current_grade_id,a.learner_id,a.learner_id,'other','SYNTHETIC_DISPUTE','open',a.created_at
        FROM attempts a WHERE a.id=?`).bind('d-i'+n,'att_i'+n).run();
    for(const [old,fresh] of [['i2','i8'],['i5','i9']]){
      await db.batch([
        db.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,
          difficulty,auto_gradable,prompt_hash,origin,payload,created_at) SELECT lesson_id,?,learner_id,subject_id,stage,activity,
          input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at FROM lesson_items WHERE lesson_id=? AND item_id=?`)
          .bind(fresh,prior,old),
        db.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at,graded_at)
          SELECT ?,learner_id,lesson_id,?,request_hash,status,created_at,graded_at FROM submissions WHERE id=?`)
          .bind('sub_'+fresh,fresh,'sub_'+old),
        db.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,
          context,status,current_grade_id,day,created_at) SELECT ?,?,learner_id,lesson_id,?,subject_id,skill_ids,activity,attempt_no,answer,
          'hint1',context,status,?,day,created_at FROM attempts WHERE id=?`)
          .bind('att_'+fresh,'sub_'+fresh,fresh,'g_'+fresh,'att_'+old),
        db.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
          SELECT ?,?,grader,result,score,feedback,created_at FROM grades WHERE id=?`)
          .bind('g_'+fresh,'att_'+fresh,'g_'+old),
      ]);
    }
  }
  async function check(arm){
    const {db,queue,bindings}=await setup(t,'ordinary-week-profile-e2e');
    await db.prepare('INSERT INTO notebook_profile_storage_gate VALUES(1,1)').run();
    const scope=arm==='notebook-only'?'notebook':'supplemental';
    const draft=makeInitialNotebookProfile(goal,'Cơ bản');
    await db.prepare(`UPDATE subjects SET topic_key=?,source_scope=?,profile_text=?,profile_auto_assessment=?,profile_private_layout=1,ai_enabled=1 WHERE id=?`)
      .bind(topic,scope,draft.text,draft.autoAssessment,subject).run();
    await updateSubject(db,owner,subject,{revision:0,goal:draft.text+'\n'+manual},new Date(),personal);
    if(arm==='B'){
      await seedMixed(db);
    }else{
      await db.batch([
        db.prepare("UPDATE grades SET result='correct',score=1 WHERE id IN ('g_i2','g_i3')"),
        db.prepare("UPDATE grades SET result='incorrect',score=0 WHERE id IN ('g_i6','g_i7')"),
      ]);
    }
    const before=await db.prepare("SELECT goal,topic_key,profile_text,revision,source_scope FROM subjects WHERE id=?").bind(subject).first();
    const rows=async (table,col,val)=>((await db.prepare(`SELECT * FROM ${table} WHERE ${col}=? ORDER BY rowid`).bind(val).all()).results);
    const oldGrades=await rows('grades','id','grade_fixture');
    const oldWeeklyGrades=(await db.prepare("SELECT * FROM grades ORDER BY id").all()).results;
    const oldLesson=(await rows('learning_lessons','id',prior))[0];
    const sources=async()=>await Promise.all(['knowledge_sources','public_reference_editions','notebook_public_source_pools'].map(table=>
      db.prepare(`SELECT count(*) n FROM ${table}`).first('n')));
    const originalSources=await sources();
    const proof=await db.prepare(`SELECT count(*) attempted,
      count(CASE WHEN a.support<>'none' THEN 1 END) assisted,
      count(CASE WHEN EXISTS(SELECT 1 FROM disputes d WHERE d.attempt_id=a.id AND d.status='open') THEN 1 END) disputed,
      count(CASE WHEN a.support='none' AND NOT EXISTS(SELECT 1 FROM disputes d WHERE d.attempt_id=a.id AND d.status='open') THEN 1 END) finalized_unaided,
      count(DISTINCT a.day) days
      FROM attempts a WHERE a.id<>'att_fixture' AND a.subject_id=? AND a.learner_id=?`).bind(subject,owner).first();
    assert.deepEqual(proof,arm==='B'
      ?{attempted:8,assisted:2,disputed:4,finalized_unaided:2,days:2}
      :{attempted:6,assisted:0,disputed:0,finalized_unaided:6,days:2});
    const noteRun=arm==='A-no-note-run'?null:
      await refreshCanonicalNotebookProfiles(db,reviewSlot,{enabled:true,clock:()=>reviewSlot});
    const noted=await db.prepare("SELECT profile_text,revision,profile_review_week FROM subjects WHERE id=?").bind(subject).first();
    const localNote=arm==='A'||arm==='notebook-only';
    assert.equal(noteRun?.changed??0,Number(localNote));
    assert.equal(noted.revision,before.revision+Number(localNote));
    if(localNote) assert.match(noted.profile_text,/6 câu tự làm lần đầu trong 2 ngày, 2 đúng, 2 đúng một phần, 2 chưa đúng/);
    else assert.equal(noted.profile_text,before.profile_text);
    assert.ok(noted.profile_text.endsWith(manual));

    const input=parseRequest({subjectId:subject,mode:'learn',clientRequestId:crypto.randomUUID()});
    const request=await createRequest(db,bindings,owner,owner,input);
    const admitted=await db.prepare("SELECT job_id,status FROM learner_requests WHERE id=?").bind(request.id).first();
    let job=null;
    if(admitted.job_id){
      await queue.send({jobId:admitted.job_id});
      for(let i=0;i<160;i++){
        job=await readJob(db,admitted.job_id);
        if(['succeeded','failed','cancelled','expired'].includes(job.status))break;
        await delay(50);
      }
    }
    const snapshot=JSON.parse(job?.context_snapshot??'null');
    const wires=(await db.prepare('SELECT wire FROM mock_provider').all()).results;
    const lessons=admitted.job_id?await rows('learning_lessons','origin_job_id',admitted.job_id):[];
    const firstPrompt=lessons[0]?JSON.parse(lessons[0].payload).items[0].prompt:null;
    const outgoing=wires.map(({wire})=>{
      assert.doesNotMatch(wire,/MANUAL_PRIVATE|PRIVATE_WEEK_(ANSWER|FEEDBACK)|weeklyPracticeProof|memory-review-v1|câu tự làm lần đầu/);
      const input=JSON.parse(JSON.parse(wire).input.split('<context>\n')[1].split('\n</context>')[0]);
      assert.equal(input.subjects[0].goal,goal);
      return input.adaptive.needsScaffold;
    });
    const after=await db.prepare('SELECT goal,topic_key,profile_text,source_scope FROM subjects WHERE id=?').bind(subject).first();
    assert.deepEqual(after,{goal,topic_key:topic,profile_text:noted.profile_text,source_scope:scope});
    assert.deepEqual((await rows('learning_lessons','id',prior))[0],oldLesson);
    assert.deepEqual(await rows('grades','id','grade_fixture'),oldGrades);
    assert.deepEqual((await db.prepare("SELECT * FROM grades ORDER BY id").all()).results,oldWeeklyGrades);
    assert.deepEqual(await sources(),originalSources);
    const receipt={arm,...proof,canonicalNotesReplaced:noteRun?.changed??0,verifiedScope:scope,
      modelFixtureCalls:wires.length,scaffoldInContext:Boolean(snapshot?.adaptive?.needsScaffold),wireScaffold:outgoing[0]??null,
      oldTeachingProofCount:snapshot?.weeklyPracticeProof?JSON.parse(snapshot.weeklyPracticeProof.evidence)[1]:null,
      newLessons:lessons.length,firstPromptExample:Boolean(firstPrompt?.startsWith('Đọc ví dụ')),
      jobStatus:job?.status??null,reason:JSON.parse(job?.outcome??'null')?.reason??null,
      oldGradesUnchanged:oldWeeklyGrades.length,oldLessonUnchanged:true,ownerEditPreserved:true,sourceTablesUnchanged:true};
    console.info('CANONICAL_TEACHING_SYNTHETIC',JSON.stringify(receipt));
    return receipt;
  }
  const a=await check('A');
  const b=await check('B');
  const restricted=await check('notebook-only');
  const noNote=await check('A-no-note-run');
  assert.deepEqual([a.canonicalNotesReplaced,a.wireScaffold,a.firstPromptExample,a.newLessons],[1,true,true,1]);
  // The exact same B data now gets an ordinary lesson without a scaffold.
  assert.deepEqual([b.canonicalNotesReplaced,b.oldTeachingProofCount,b.wireScaffold,b.firstPromptExample,b.newLessons],[0,null,false,false,1]);
  // The new local profile scan is independent from model/source permission.
  assert.deepEqual([restricted.canonicalNotesReplaced,restricted.modelFixtureCalls,restricted.scaffoldInContext,restricted.newLessons],[1,0,false,0]);
  assert.deepEqual([noNote.canonicalNotesReplaced,noNote.wireScaffold,noNote.firstPromptExample,noNote.newLessons],[0,true,true,1]);
});
