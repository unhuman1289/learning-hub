import { solReceipt } from './fixtures/sol-receipt.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { memoryDb } from './d1-adapter.mjs';
import { insertLessonV2 } from '../lib/lesson-v2/store.ts';
import { saveDraft } from '../lib/lesson-v2/actions.ts';
import { signValue } from '../lib/household.ts';
import { recoverAssessmentHandoff, dispatchLinkedAssessment } from '../lib/ai-jobs/assessment-recovery.ts';
import { enqueue } from '../lib/ai-jobs/queue.ts';
import { parseSubmission } from '../lib/evidence/submit.ts';
import { sha256Hex } from '../lib/hash.ts';
import { createBackup } from '../lib/backup-store.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { applyResult } from '../lib/ai-jobs/result.ts';
import { recoverSkillsTick } from '../lib/learner-model/nightly.ts';
import { recomputeSkill, recoverSubmissionSkills } from '../lib/learner-model/recompute.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/contracts/lesson-v2/deutsch-modalverb.json', import.meta.url)));
const rollbackReadiness = readFileSync(new URL('../scripts/assessment-rollback-status.sql', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../drizzle/0044_assessment_work.sql', import.meta.url), 'utf8');
const tutorEvidenceMigration = readFileSync(new URL('../drizzle/0079_tutor_evidence.sql', import.meta.url), 'utf8');
const learner = 'prf_00000000000000000010';
const subject = 'sub_00000000000000000010';
const start = new Date('2026-03-28T08:00:00Z');
const origin = 'http://localhost';
const platform = { env: {}, headers: new Headers() };
globalThis.assessmentRecoveryFixture = platform;

// Execute the actual route, household profile auth and access policy. Stub only the two framework bindings.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers')
      return next('data:text/javascript,export const env=globalThis.assessmentRecoveryFixture.env', context);
    if (specifier === 'next/headers')
      return next('data:text/javascript,export const headers=()=>globalThis.assessmentRecoveryFixture.headers', context);
    try { return next(specifier, context); } catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier + '.ts', context);
      throw error;
    }
  },
});
const route = await import('../app/api/lessons/[id]/submissions/route.ts');
const feedback = await import('../app/api/lessons/[id]/feedback/route.ts');
hooks.deregister();

function setClock(db, at) {
  db.setSqlClock(at);
  return at;
}

async function setup(t, through) {
  const db = memoryDb({ through });
  t.after(() => db.sqlite.close());
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const tick = (date) => {
    t.mock.timers.setTime(+date);
    return setClock(db, date);
  };
  tick(start);
  db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner',?,'learner','active',1)")
    .run(learner, 'profile+' + learner + '@local.invalid');
  db.sqlite.prepare("INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES(?,?,'Deutsch','skill','active',?,'t','t')")
    .run(subject, learner, learner);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(learner);
  const lesson = await insertLessonV2(db, { learnerId: learner, subjectId: subject, day: '2026-03-28', lesson: fixture });
  const sent = [];
  const env = {
    DB: db, HOUSEHOLD_GATE: 'passphrase', PROFILE_COOKIE_SECRET: 'synthetic-cookie-signing-key-only',
    OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'synthetic-gate-only', AI_QUEUE: { send: async body => sent.push(body) },
  };
  Object.assign(platform.env, env);
  platform.headers = new Headers({ cookie: 'lh_profile=' + await signValue(env.PROFILE_COOKIE_SECRET, learner) });
  const endpoint = origin + '/api/lessons/' + lesson;
  const context = { params: Promise.resolve({ id: lesson }) };
  const submit = input => route.POST(new Request(endpoint + '/submissions', {
    method: 'POST', headers: { origin }, body: typeof input === 'string' ? input : JSON.stringify(input),
  }), context);
  const reconcile = key => route.GET(new Request(endpoint + '/submissions?clientSubmissionId=' + key), context);
  const watch = (id, state) => feedback.GET(new Request(endpoint + '/feedback?watch=' + id + '&states=' + state), context);
  return { db, tick, lesson, env, sent, submit, reconcile, watch };
}

function pack(db, lesson, { whole = false, largeSelected = false, count = 70 } = {}) {
  const choice = fixture.items.find(item => item.input === 'choice');
  db.sqlite.prepare('DELETE FROM lesson_items WHERE lesson_id=?').run(lesson);
  db.sqlite.prepare("UPDATE learning_lessons SET payload=json_set(payload,'$.gradingMode',?) WHERE id=?")
    .run(whole ? 'whole-lesson' : 'by-stage', lesson);
  const write = db.sqlite.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,
    skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
    VALUES(?,?,?,?,?,'recognize','choice','[]',1,1,'fixture','plan',?,'t')`);
  for (let index = 1; index <= count; index++) {
    const id = 'i' + index;
    const prompt = largeSelected && index === count ? 'Ä'.repeat(75_000) : choice.prompt;
    write.run(lesson, id, learner, subject, index <= 25 ? 'retrieval' : 'guided', JSON.stringify({ ...choice, id, prompt }));
  }
  return choice;
}

const input = (answers, draftRevision = 0, stage = null) =>
  ({ clientSubmissionId: crypto.randomUUID(), answers, draftRevision, stage });

const n = (db, table) => db.sqlite.prepare('SELECT count(*) AS n FROM ' + table).get().n;
const jobCount = db => db.sqlite.prepare("SELECT count(*) AS n FROM ai_jobs WHERE purpose='submission'").get().n;
const work = (db, id) => db.sqlite.prepare('SELECT * FROM assessment_work WHERE submission_id=?').get(id);
const plus = (date, seconds) => new Date(+date + seconds * 1000);

for (const history of ['unselected','selected','selected with an earlier goal job']) test(
  `authenticated whole-lesson POST reserves the correct Berlin writer (${history})`, async t=>{
    const {db,tick,lesson,submit,reconcile}=await setup(t);
    const count=5;
    const choice=pack(db,lesson,{whole:true,count});
    const cohort=history!=='unselected';
    platform.env.GOAL_ASSIGNMENT_WRITER=JSON.stringify({fromDay:'2026-03-30',learnerIds:cohort?[learner]:['other-profile']});
    t.after(()=>delete platform.env.GOAL_ASSIGNMENT_WRITER);
    if(history==='selected with an earlier goal job') {
      db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,
        priority,status,dedupe_key,created_at,updated_at,expires_at,assignment_protocol)
        VALUES('job_00112233445566778899','plan','daily','scheduled',?,?,'2026-03-27',40,'cancelled',
          'fixture:previous-goal','t','t','2099',1)`).run(learner,subject);
    }
    const before=tick(new Date('2026-03-29T21:59:59Z'));
    const body=input(Object.fromEntries(Array.from({length:count},(_,index)=>['i'+(index+1),{answer:choice.key.correct[0]}])));
    const first=await submit(body);
    assert.equal(first.status,200,await first.clone().text());
    const saved=(await first.json()).submission;
    assert.equal(saved.attempts.length,count);
    assert.equal(db.sqlite.prepare('SELECT created_at FROM submissions WHERE id=?').get(saved.id).created_at,before.toISOString());
    const select=db.sqlite.prepare(`SELECT id,learner_id,ref_id,learning_day,assignment_protocol FROM ai_jobs
      WHERE kind='plan' AND purpose='daily' AND subject_id=? AND learning_day>='2026-03-30'`);
    const [reserved]=select.all(subject);
    assert.deepEqual({...reserved},{id:reserved.id,learner_id:learner,ref_id:lesson,learning_day:'2026-03-30',
      assignment_protocol:Number(cohort)});
    tick(new Date('2026-03-29T22:00:00Z'));
    const replay=await submit(body);
    assert.equal(replay.status,200);
    assert.equal((await replay.json()).submission.id,saved.id);
    assert.equal((await reconcile(body.clientSubmissionId)).status,200);
    assert.equal(select.all(subject).length,1);
  });

test('70-item legacy whole-lesson route loads only selected payload and keeps blank solution retries', async t => {
  const { db, lesson, submit, reconcile, sent } = await setup(t);
  const choice = pack(db, lesson, { whole: true, largeSelected: true });
  const selectedPayload = db.sqlite.prepare("SELECT length(CAST(payload AS BLOB)) AS bytes FROM lesson_items WHERE lesson_id=? AND item_id='i70'").get(lesson);
  assert.ok(selectedPayload.bytes > 150_000);
  db.sqlite.prepare("UPDATE learning_lessons SET support=? WHERE id=?").run(JSON.stringify({ i70: 'solution' }), lesson);
  const rawPrepare = db.prepare;
  const payloadReads = [];
  t.mock.method(db, 'prepare', sql => {
    const statement = rawPrepare(sql);
    if (!sql.startsWith('SELECT i.item_id,i.payload,')) return statement;
    const bind = statement.bind;
    statement.bind = (...args) => { payloadReads.push(JSON.parse(args[0])); return bind(...args); };
    return statement;
  });
  const seed = input({ i70: { answer: choice.key.correct[0] } });
  const first = await submit(seed);
  assert.equal(first.status, 200);
  const saved = await first.json();
  assert.equal(saved.draftRevision, 1);
  assert.equal(saved.submission.attempts[0].result, 'correct');
  assert.deepEqual(payloadReads, [['i70']]);
  const clear = input({ i70: { answer: '' } }, 1);
  const retryResponse = await submit(clear);
  assert.equal(retryResponse.status, 200);
  const retry = (await retryResponse.json()).submission;
  assert.equal(retry.attempts[0].attempt_no, 2);
  assert.equal(retry.attempts[0].retry_of, saved.submission.attempts[0].id);
  assert.equal(retry.attempts[0].feedback, 'Đã xem đáp án.');
  assert.deepEqual(payloadReads, [['i70'], ['i70']]);
  await saveDraft(db, learner, lesson, { revision: 2, answers: clear.answers });
  assert.equal((await (await submit(clear)).json()).draftRevision, 3);
  assert.equal((await (await reconcile(clear.clientSubmissionId)).json()).draftRevision, 3);
  const same = await submit(input(clear.answers, 3));
  assert.equal(same.status, 200, 'unattempted blanks still form a valid selection');
  assert.deepEqual((await same.json()).submission.attempts, []);
  assert.equal(n(db, 'attempts'), 2);
  assert.equal(n(db, 'grades'), 2);
  assert.equal(n(db, 'assessment_work'), 0);
  assert.deepEqual(sent, []);
});

test('25 legacy stage attempts and grades use one bounded batch and POST never runs assessment admission', async t => {
  const { db, lesson, submit, sent } = await setup(t);
  const choice = pack(db, lesson);
  const wrong = choice.choices.find(option => !choice.key.correct.includes(option.id)).id;
  const answers = Object.fromEntries(Array.from({ length: 25 }, (_, i) => ['i' + (i + 1), { answer: wrong }]));
  const sizes = [];
  const batch = db.batch;
  t.mock.method(db, 'batch', statements => {
    sizes.push(statements.length);
    return batch(statements);
  });
  const request = input(answers, 0, 'retrieval');
  const response = await submit(request);
  assert.equal(response.status, 200);
  const saved = await response.json();
  assert.equal(saved.submission.attempts.length, 25);
  assert.equal(saved.assessmentState, 'ready', 'the available grades do not depend on diagnostic work');
  assert.equal(saved.aiPending, false);
  assert.deepEqual(sizes, [11]);
  assert.equal(Number(/d1_statements;desc="([0-9]+)"/.exec(response.headers.get("server-timing"))[1]), 22);
  assert.equal(n(db, 'grades'), 25);
  assert.equal(n(db, 'assessment_work'), 1);
  assert.equal(n(db, 'ai_jobs'), 0);
  assert.equal(n(db, 'assessment_admission'), 0);
  assert.deepEqual(sent, []);
  assert.equal((await (await submit(request)).json()).submission.id, saved.submission.id);
});

test('POST confirms an ambiguous commit and GET has no writes, then linked retry survives pause', async t => {
  const { db, lesson, tick, env, sent, submit, reconcile, watch } = await setup(t);
  const body = input({ i3: { answer: 'Wir möchten üben.' } });
  const realBatch = db.batch;
  const loseResponse = t.mock.method(db, 'batch', async statements => {
    const result = await realBatch(statements);
    if (statements.some(statement => statement.sql.includes('INSERT INTO submissions'))) throw new Error('simulated lost response');
    return result;
  });
  const response = await submit(body);
  loseResponse.mock.restore();
  assert.equal(response.status, 200);
  const saved = await response.json();
  const id = saved.submission.id, attempt = saved.submission.attempts[0].id;
  assert.equal(saved.assessmentState, 'handoff');
  assert.equal(saved.aiPending, false);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM ai_jobs WHERE kind='plan' AND purpose='daily'").get().n, 1);
  assert.deepEqual(sent, []);
  const before = db.sqlite.prepare('SELECT total_changes() AS n').get().n;
  assert.equal((await (await reconcile(body.clientSubmissionId)).json()).submission.id, id);
  assert.equal(db.sqlite.prepare('SELECT total_changes() AS n').get().n, before);
  const conflict = await submit(input(body.answers, 1));
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'assessment_pending');

  await Promise.all([recoverAssessmentHandoff(db, env, start), recoverAssessmentHandoff(db, env, start)]);
  const linked = work(db, id);
  assert.equal(linked.phase, 'linked');
  assert.equal(linked.slot, 1);
  assert.equal(jobCount(db), 1);
  assert.deepEqual(sent, []);
  assert.deepEqual(await (await watch(attempt, 'handoff')).json(), { changed: true, states: { [attempt]: 'grading' } });
  assert.equal((await (await reconcile(body.clientSubmissionId)).json()).aiPending, true);

  const paused = { ...env, ASSESSMENT_ADMISSION_PAUSED: 'true' };
  const failed = { ...paused, AI_QUEUE: { send: async body => { sent.push(body); throw new Error('simulated send failure'); } } };
  await assert.rejects(dispatchLinkedAssessment(db, failed), /simulated send failure/);
  assert.equal(work(db, id).slot, 1);
  assert.equal(work(db, id).sends, 1);
  await dispatchLinkedAssessment(db, paused);
  assert.equal(sent.length, 1);
  tick(plus(start, 300));
  await dispatchLinkedAssessment(db, paused);
  assert.deepEqual(sent, [{ jobId: linked.job_id }, { jobId: linked.job_id }]);
  assert.equal(jobCount(db), 1);
  db.sqlite.prepare("UPDATE ai_jobs SET status='failed' WHERE id=?").run(linked.job_id);
  assert.deepEqual(await (await watch(attempt, 'grading')).json(), { changed: true, states: { [attempt]: 'incomplete' } });
  tick(plus(start, 900));
  await dispatchLinkedAssessment(db, paused);
  assert.equal(work(db, id).slot, null);
  const retry = await submit(input(body.answers, 1));
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).submission.attempts[0].retry_of, attempt);
  assert.equal(n(db, 'attempts'), 2);
  assert.equal(db.sqlite.prepare('SELECT subject_id FROM learning_lessons WHERE id=?').get(lesson).subject_id, subject);
});

test('unchanged legacy work returns 400, invalid draft revision or request reuse returns a typed 409', async t => {
  const { db, lesson, submit } = await setup(t);
  const choice = pack(db, lesson, { whole: true, count: 1 });
  const first = input({ i1: { answer: choice.key.correct[0] } });
  assert.equal((await submit(first)).status, 200);
  const before = db.sqlite.prepare('SELECT total_changes() AS n').get().n;
  assert.equal((await submit(input(first.answers, 1))).status, 400);
  const stale = await submit(input(first.answers, 0));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'revision_conflict');
  const changedKey = await submit({ ...first, answers: {} });
  assert.equal(changedKey.status, 409);
  assert.equal((await changedKey.json()).code, 'submission_conflict');
  assert.equal(db.sqlite.prepare('SELECT total_changes() AS n').get().n, before);
});

test('missing draft CAS, attempt, grade, final status or work rolls back the complete route batch', async t => {
  const { db, lesson, submit, reconcile } = await setup(t);
  const choice = pack(db, lesson, { count: 2 });
  const wrong = choice.choices.find(option => !choice.key.correct.includes(option.id)).id;
  const answers = { i1: { answer: wrong }, i2: { answer: wrong } };
  const request = input(answers);
  const batch = db.batch;
  const failures = ['UPDATE learning_lessons SET draft', 'INSERT INTO attempts', 'INSERT INTO grades',
    'UPDATE submissions SET status', 'INSERT INTO assessment_work'];
  const quiet = t.mock.method(console, 'error', () => {});
  for (const prefix of failures) {
    const omit = t.mock.method(db, 'batch', statements => batch(statements.filter(statement => !statement.sql.startsWith(prefix))));
    assert.equal((await submit(request)).status, 503, prefix);
    omit.mock.restore();
    const read = await (await reconcile(request.clientSubmissionId)).json();
    assert.equal(read.submission, null);
    assert.equal(read.draftRevision, 0);
    for (const table of ['submissions', 'attempts', 'grades', 'assessment_work', 'ai_apply_guards'])
      assert.equal(n(db, table), 0, table);
  }
  quiet.mock.restore();
  assert.equal((await submit(request)).status, 200);
  assert.equal(n(db, 'submissions'), 1);
  assert.equal(n(db, 'attempts'), 2);
  assert.equal(n(db, 'grades'), 2);
  assert.equal(n(db, 'assessment_work'), 1);
});

test('D1 deadline fences final handoff write and repair POST accepts the unchanged answer at that second', async t => {
  const { db, tick, env, submit, watch } = await setup(t);
  const body = input({ i3: { answer: 'Wir möchten üben.' } });
  const saved = (await (await submit(body)).json()).submission;
  const deadline = plus(start, 129600);
  const beforeDeadline = plus(deadline, -1);
  tick(beforeDeadline);
  const realBatch = db.batch;
  let reachedFinal = false;
  const patch = t.mock.method(db, 'batch', statements => {
    return realBatch(statements.map(statement => {
      if (!statement.sql.includes("phase=CASE WHEN (SELECT total")) return statement;
      reachedFinal = true;
      return { sql: statement.sql.replaceAll(beforeDeadline.toISOString(), deadline.toISOString()), params: statement.params };
    }));
  });
  const before = await watch(saved.attempts[0].id, 'handoff');
  assert.equal((await before.json()).changed, false);
  await recoverAssessmentHandoff(db, env, beforeDeadline);
  patch.mock.restore();
  assert.equal(reachedFinal, true);
  assert.equal(jobCount(db), 0);
  assert.equal(work(db, saved.id).slot, null);
  assert.equal(db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(saved.id).ai_job_id, null);
  assert.equal(db.sqlite.prepare('SELECT total FROM assessment_admission').get().total, null);
  tick(deadline);
  assert.deepEqual(await (await watch(saved.attempts[0].id, 'handoff')).json(),
    { changed: true, states: { [saved.attempts[0].id]: 'incomplete' } });
  const repair = await submit(input(body.answers, 1));
  assert.equal(repair.status, 200);
  assert.equal((await repair.json()).submission.attempts[0].retry_of, saved.attempts[0].id);
});

test('backup and schema transition preserve legacy records and pause can drain restored linked work', async t => {
  const { db, lesson, env, sent, submit, tick } = await setup(t, '0043');
  const legacy = db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('subm_legacy',?,?,'whole-lesson','legacy-key','legacy-hash','deferred','2026-03-20T08:00:00Z')`);
  legacy.run(learner, lesson);
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at)
    VALUES('att_legacy','subm_legacy',?,?,'i3',?,'[]','transform',1,'Wir möchten üben.','none','lesson','pending','2026-03-20','2026-03-20T08:00:00Z')`)
    .run(learner, lesson, subject);
  const original = db.sqlite.prepare("SELECT * FROM attempts WHERE id='att_legacy'").get();
  const oldSnapshot = await createBackup(db, learner, start);
  delete oldSnapshot.tables.assessment_work;
  delete oldSnapshot.tables.assessment_admission;
  delete oldSnapshot.tables.submission_skill_work;
  delete oldSnapshot.tables.assessment_rollback_fence;
  db.sqlite.exec(migration);
  const migrations = new URL('../drizzle/',import.meta.url);
  for(const name of readdirSync(migrations).filter(name=>name.endsWith('.sql') && name.slice(0,4)>'0044').sort())
    db.sqlite.exec(readFileSync(new URL(name,migrations),'utf8'));
  const migratedAttempt = {...original,tutor_evidence:'none'};
  assert.deepEqual({...db.sqlite.prepare("SELECT * FROM attempts WHERE id='att_legacy'").get()}, {...migratedAttempt,listening_plays:null});
  assert.equal(n(db, 'assessment_work'), 0);
  const restoredBefore = memoryDb();
  t.after(() => restoredBefore.sqlite.close());
  restoredBefore.sqlite.exec(buildRestoreSql(oldSnapshot));
  assert.deepEqual({...restoredBefore.sqlite.prepare("SELECT * FROM attempts WHERE id='att_legacy'").get()}, migratedAttempt);
  assert.equal(n(restoredBefore, 'assessment_work'), 0);

  const request = input({ i3: { answer: original.answer } });
  const response = await submit(request);
  assert.equal(response.status, 200);
  const intake = (await response.json()).submission;
  assert.equal(intake.attempts[0].retry_of, original.id);
  const restoredHandoff = memoryDb();
  t.after(() => restoredHandoff.sqlite.close());
  restoredHandoff.sqlite.exec(buildRestoreSql(await createBackup(db, learner, start)));
  assert.deepEqual(work(restoredHandoff, intake.id), work(db, intake.id));
  const paused = { ...env, ASSESSMENT_ADMISSION_PAUSED: 'true' };
  await recoverAssessmentHandoff(restoredHandoff, paused, setClock(restoredHandoff, start));
  assert.equal(jobCount(restoredHandoff), 0);

  await recoverAssessmentHandoff(db, env, start);
  const linked = work(db, intake.id);
  assert.equal(linked.phase, 'linked');
  const restoredAfter = memoryDb();
  t.after(() => restoredAfter.sqlite.close());
  restoredAfter.sqlite.exec(buildRestoreSql(await createBackup(db, learner, start)));
  assert.deepEqual(work(restoredAfter, intake.id), linked);
  await recoverAssessmentHandoff(restoredAfter, paused, setClock(restoredAfter, start));
  assert.deepEqual(work(restoredAfter, intake.id), linked);
  await dispatchLinkedAssessment(restoredAfter, paused);
  assert.deepEqual(sent, [{ jobId: linked.job_id }]);
  assert.equal(jobCount(restoredAfter), 1);
  assert.deepEqual({...restoredAfter.sqlite.prepare("SELECT * FROM attempts WHERE id='att_legacy'").get()}, migratedAttempt);
  tick(plus(start, 900));
});

function seedHandoffs(db, lesson) {
  const sub = db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES(?,?,?,'whole-lesson',?,'fixture','deferred',?)`);
  const handoff = db.sqlite.prepare(`INSERT INTO assessment_work(
    submission_id,learner_id,lesson_id,subject_id,needs_vision,phase,due_at,handoff_deadline
  ) VALUES(?,?,?,?,0,'handoff',?,?)`);
  return (id, when) => {
    sub.run(id, learner, lesson, id, when.toISOString());
    handoff.run(id, learner, lesson, subject, +when / 1000, +when / 1000 + 129600);
  };
}

test('FIFO uses both due indexes and admits 120 older rows through continuous arrivals and a lost permit', async t => {
  const { db, lesson, env, sent } = await setup(t);
  const seed = seedHandoffs(db, lesson);
  const old = Array.from({ length: 120 }, (_, index) => 'old_' + index);
  old.forEach(id => seed(id, start));
  for (const phase of ['handoff', 'linked']) {
    const plan = db.sqlite.prepare(`EXPLAIN QUERY PLAN SELECT seq FROM assessment_work INDEXED BY assessment_work_${phase}_due
      WHERE phase='${phase}' AND due_at<=? ORDER BY due_at,seq LIMIT 1`).all(+start / 1000);
    assert.ok(plan.some(row => row.detail.includes('assessment_work_' + phase + '_due')), JSON.stringify(plan));
    assert.ok(!plan.some(row => row.detail.includes('TEMP B-TREE')), JSON.stringify(plan));
  }
  const realBatch = db.batch;
  const crash = t.mock.method(db, 'batch', async statements => {
    await realBatch(statements);
    throw new Error('simulated Worker loss after reservation');
  });
  await assert.rejects(recoverAssessmentHandoff(db, env, start), /Worker loss/);
  crash.mock.restore();
  assert.equal(work(db, old[0]).due_at, +start / 1000);
  assert.equal(work(db, old[0]).lease_until, +start / 1000 + 120);
  const status = db.sqlite.prepare("UPDATE ai_jobs SET status='succeeded' WHERE id=?");
  for (let index = 1; index <= 361; index++) {
    const at = setClock(db, plus(start, index * 300));
    if (index <= 359) seed('new_' + index, at);
    await Promise.all([recoverAssessmentHandoff(db, env, at), dispatchLinkedAssessment(db, env)]);
    if (sent.length) status.run(sent.pop().jobId);
  }
  const admitted = db.sqlite.prepare("SELECT ref_id FROM ai_jobs WHERE purpose='submission' ORDER BY rowid").all().map(row => row.ref_id);
  assert.deepEqual(admitted, old);
  assert.equal(work(db, old.at(-1)).phase, 'linked');
  assert.equal(n(db, 'ai_apply_guards'), 0);
});

test('stale handoff token cannot mutate job, quota or link, and eight crashed reservations terminate', async t => {
  const { db, lesson, env } = await setup(t);
  seedHandoffs(db, lesson)('stubborn', start);
  const realBatch = db.batch;
  const invalidate = t.mock.method(db, 'batch', statements => {
    if (statements.some(statement => statement.sql.startsWith('WITH day_rows'))) {
      db.sqlite.prepare("UPDATE assessment_work SET token='replacement' WHERE submission_id='stubborn'").run();
    }
    return realBatch(statements);
  });
  await recoverAssessmentHandoff(db, env, start);
  invalidate.mock.restore();
  assert.equal(jobCount(db), 0);
  assert.equal(work(db, 'stubborn').token, 'replacement');
  assert.equal(db.sqlite.prepare('SELECT total FROM assessment_admission').get().total, null);
  const crash = t.mock.method(db, 'batch', async statements => {
    await realBatch(statements);
    throw new Error('simulated Worker loss');
  });
  for (let i = 1; i < 8; i++) {
    const when = setClock(db, plus(start, i * 900));
    await assert.rejects(recoverAssessmentHandoff(db, env, when), /Worker loss/);
  }
  crash.mock.restore();
  assert.equal(work(db, 'stubborn').failures, 8);
  const next = setClock(db, plus(start, 8 * 900));
  await recoverAssessmentHandoff(db, env, next);
  assert.equal(work(db, 'stubborn').phase, 'stopped');
  assert.equal(work(db, 'stubborn').reason, 'retry_limit');
  assert.equal(jobCount(db), 0);
});

test('a full quota memo defers to the next Berlin day across DST without a second tally', async t => {
  const { db, lesson, env } = await setup(t);
  const seed = seedHandoffs(db, lesson);
  const day = new Date('2026-03-29T00:00:00Z');
  seed('first', day);
  seed('second', day);
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,learning_day,priority,status,
    dedupe_key,created_at,updated_at,expires_at) VALUES('fixture_plan','plan','daily','scheduled',?,
    '2026-03-29',10,'succeeded','plan_fixture','t','t','t')`).run(learner);
  const capped = { ...env, AI_JOBS_DAILY_CAP: '1' };
  const batch = db.batch;
  let tallies = 0;
  t.mock.method(db, 'batch', statements => {
    if (statements.some(statement => statement.sql.startsWith('WITH day_rows'))) tallies++;
    return batch(statements);
  });
  await recoverAssessmentHandoff(db, capped, setClock(db, day));
  await recoverAssessmentHandoff(db, capped, setClock(db, plus(day, 900)));
  const nextBerlinDay = Date.parse('2026-03-29T22:00:00Z') / 1000;
  assert.equal(work(db, 'first').due_at, nextBerlinDay);
  assert.equal(work(db, 'second').due_at, nextBerlinDay);
  assert.equal(tallies, 1);
  assert.equal(jobCount(db), 0);
});

test('large UTF-8 request splits bind batches atomically and returns saved before the skill budget is exhausted', async t => {
  const { db, lesson, submit, tick } = await setup(t);
  pack(db, lesson, { whole: true, count: 25 });
  const seed = db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,?,?,'active','user','t','t')`);
  const attach = db.sqlite.prepare('UPDATE lesson_items SET skill_ids=? WHERE lesson_id=? AND item_id=?');
  const answers = {};
  for (let index = 1; index <= 25; index++) {
    const id = 'skill_' + index;
    seed.run(id, subject, learner, id, 'Fixture skill ' + index);
    attach.run(JSON.stringify([id]), lesson, 'i' + index);
    answers['i' + index] = { answer: '漢'.repeat(8000) };
  }
  const sizes = [];
  const originalBatch = db.batch;
  t.mock.method(db, 'batch', statements => {
    if (statements.some(statement => statement.sql.startsWith('INSERT INTO submissions'))) sizes.push(statements.length);
    return originalBatch(statements);
  });
  const log = t.mock.method(console, 'error', () => {});
  const body = JSON.stringify(input(answers));
  const size = Buffer.byteLength(body);
  const response = await submit(body + ' '.repeat(1_399_999 - size));
  assert.equal(response.status, 200);
  const { submission } = await response.json();
  assert.equal(submission.attempts.length, 25);
  assert.equal(n(db, 'grades'), 25);
  assert.equal(sizes.length, 1);
  assert.ok(sizes[0] > 10, 'legacy-size answer binds are split inside the same transaction');
  assert.ok(Number(/d1_statements;desc="([0-9]+)"/.exec(response.headers.get('server-timing'))[1]) <= 40);
  assert.ok(n(db, 'skill_states') > 0 && n(db, 'skill_states') < 25);
  assert.ok(log.mock.calls.some(call => call.arguments[0].includes('recompute did not finish')));
  const remaining = n(db, 'submission_skill_work');
  assert.ok(remaining > 0);
  const replay = await submit(body);
  assert.equal((await replay.json()).submission.id, submission.id);
  assert.ok(n(db, 'submission_skill_work') < remaining, 'replay processes only unfinished skills');
  const later = plus(start, 3600);
  tick(later);
  for (let pass = 0; pass < 25 && n(db, 'submission_skill_work') > 0; pass++)
    assert.deepEqual(await recoverSubmissionSkills(db, later, 1), { refreshed: 1, failed: 0 });
  assert.equal(n(db, 'submission_skill_work'), 0);
  assert.equal(n(db, 'skill_states'), 25);
  assert.equal(n(db, 'submissions'), 1);
  assert.equal(n(db, 'grades'), 25);
});

test('adopts a recent unqueued legacy attempt and grades the same ID across a rollback drain', async t => {
  const { db, lesson, env, submit, tick, watch } = await setup(t, '0043');
  const stamp = plus(start, -600).toISOString();
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('subm_pending_legacy',?,?,'whole-lesson','legacy-key','legacy-hash','deferred',?)`).run(learner, lesson, stamp);
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at)
    VALUES('att_00000000000000000099','subm_pending_legacy',?,?,'i3',?,'[]','transform',1,'Wir möchten üben.','none','lesson','pending','2026-03-28',?)`)
    .run(learner, lesson, subject, stamp);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('subm_newer',?,?,'retrieval','newer-key','newer-hash','graded',?)`).run(learner, lesson, start.toISOString());
  const insertAttempt = db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at) VALUES(?,?,?,?,?,?,'[]','recall',?,'Từ thử.','none','lesson',?,'2026-03-28',?)`);
  insertAttempt.run('att_00000000000000000100', 'subm_pending_legacy', learner, lesson, 'i2', subject, 1, 'pending', stamp);
  insertAttempt.run('att_00000000000000000101', 'subm_newer', learner, lesson, 'i2', subject, 2, 'graded', start.toISOString());
  db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
    VALUES('gr_fixture_newer','att_00000000000000000101','auto','incorrect',0,'Bài thử.',?)`).run(start.toISOString());
  db.sqlite.prepare("UPDATE attempts SET current_grade_id='gr_fixture_newer' WHERE id='att_00000000000000000101'").run();
  db.sqlite.exec(tutorEvidenceMigration + migration + readFileSync(new URL('../drizzle/0045_notebook_intent.sql', import.meta.url), 'utf8') +
    readFileSync(new URL('../drizzle/0046_language_assignments.sql', import.meta.url), 'utf8') +
    readFileSync(new URL('../drizzle/0050_language_journeys.sql', import.meta.url), 'utf8') +
    readFileSync(new URL('../drizzle/0051_goal_assignment.sql', import.meta.url), 'utf8') +
    readFileSync(new URL('../drizzle/0054_source_scope.sql', import.meta.url), 'utf8') +
    readFileSync(new URL('../drizzle/0056_reviewed_public_sources.sql', import.meta.url), 'utf8') +
    readFileSync(new URL('../drizzle/0057_knowledge_weekly.sql', import.meta.url), 'utf8') +
    readFileSync(new URL('../drizzle/0094_public_reference_rotation.sql', import.meta.url), 'utf8'));
  assert.equal((await (await watch('att_00000000000000000099', 'handoff')).json()).states.att_00000000000000000099, 'handoff');
  assert.equal(n(db, 'assessment_work'), 0);
  const pastHandoff = await submit(input({ i2: { answer: 'Haus' } }));
  assert.equal(pastHandoff.status, 409);
  db.sqlite.exec('INSERT INTO assessment_rollback_fence(id) VALUES(1)');
  const readiness = () => db.prepare(rollbackReadiness).first();
  assert.equal((await readiness()).unclaimed_recent, 1);
  assert.equal((await readiness()).skill_scan_open, 1);
  await recoverSkillsTick(db, start);
  assert.equal((await readiness()).skill_scan_open, 1, 'a page of the transition sweep is not a completed sweep');
  await recoverSkillsTick(db, start);
  await recoverAssessmentHandoff(db, env, start);
  const linked = work(db, 'subm_pending_legacy');
  assert.equal(linked.phase, 'linked');
  assert.deepEqual({ ...await readiness() }, {
    submissions_frozen: 1, skill_work: 0, skill_scan_open: 0, handoffs: 0, pending_without_compatible_job: 1, unclaimed_recent: 0, unclaimed_expired: 0, active_legacy_jobs: 1,
  });
  assert.equal(n(db, 'attempts'), 3);
  assert.equal(jobCount(db), 1);
  const client = {
    id: 'legacy-worker-fixture', scopes: ['jobs:assess'], purposes: ['submission'],
    triggers: ['on_demand', 'deferred'], learnerIds: [learner],
  };
  const time = plus(start, 300);
  tick(time);
  const [lease] = await leaseJobs(db, client, {
    kinds: ['assess'], capabilities: ['lesson-v3'], max: 1,
    runner: { name: 'synthetic', version: '1', model: 'none' },
  }, 'test', time);
  assert.equal(lease.jobId, linked.job_id);
  const context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
  assert.equal(context.attempts.length, 1);
  const attempt = context.attempts[0];
  assert.equal(attempt.attemptId, 'att_00000000000000000099');
  const response = await applyResult(db, client, lease.jobId, lease.leaseToken, {
    contract: 'assess-result/1', contextHash: context.contextHash, summary: 'Bài thử',
    grades: [{ attemptId: attempt.attemptId, result: 'correct', score: 1,
      rubricScores: attempt.rubric.map(r => ({ criterion: r.criterion, points: r.points, max: r.points })),
      feedback: 'Đúng trong bài thử.', correction: attempt.answer, errors: [], checkItem: null }],
    diagnosis: [], masteryProposals: [], errorPatternUpdates: [], reviewProposals: [], recheckDecision: null,
    usage: { model: 'none', inputTokens: 0, outputTokens: 0, ms: 0 },
  }, false, time);
  assert.equal(response.status, 200);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM grades WHERE attempt_id='att_00000000000000000099'").get().n, 1);
  assert.equal((await readiness()).pending_without_compatible_job, 0);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM grades WHERE attempt_id='att_00000000000000000100'").get().n, 0);
  const frozen = await submit(input({ i2: { answer: 'Haus' } }));
  assert.equal(frozen.status, 503, JSON.stringify(await frozen.json()));
  assert.equal(n(db, 'submissions'), 2);
});

test('a canonical job keeps the valid grade through two supersessions and an overlapping skill refresh', async t => {
  const { db, lesson, env } = await setup(t);
  const old = 'subm_unlinked_job', newer = 'subm_newer_job';
  const insertSubmission = db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES(?,?,?,'guided',?,?,'deferred',?)`);
  for (const id of [old, newer]) insertSubmission.run(id, learner, lesson, id, id, start.toISOString());
  const insertAttempt = db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at) VALUES(?,?,?,?,?,?,'[]','transform',?,'Wir üben.','none','lesson','pending','2026-03-28',?)`);
  const add = (n, submission, item, no) => {
    const id = 'att_' + String(n).padStart(20, '0');
    insertAttempt.run(id, submission, learner, lesson, item, subject, no, start.toISOString());
    return id;
  };
  const replacedBefore = add(150, old, 'i2', 1);
  const kept = add(151, old, 'i3', 1);
  const replacedAfter = add(152, old, 'i5', 1);
  add(153, newer, 'i2', 2);
  const replacedDuringFallback = add(155, old, 'i4', 1);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES('sk_fallback',?,?,'fallback','Synthetic skill','active','user',?,?)`).run(subject, learner, start.toISOString(), start.toISOString());
  const autoGraded = add(157, old, 'i1', 1);
  db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
    VALUES('gr_before_fallback',?,'auto','correct',1,'Bài thử.',?)`).run(autoGraded,start.toISOString());
  db.sqlite.prepare(`UPDATE attempts SET status='graded',current_grade_id='gr_before_fallback' WHERE id=?`).run(autoGraded);
  db.sqlite.prepare(`UPDATE attempts SET skill_ids='["sk_fallback"]' WHERE id IN (?,?)`).run(kept,autoGraded);
  db.sqlite.prepare(`INSERT INTO submission_skill_work(submission_id,skill_id,learner_id,lesson_id,due_at)
    VALUES(?,'sk_fallback',?,?,?)`).run(old,learner,lesson,+start/1000);
  const skillWork = db.sqlite.prepare("SELECT generation FROM submission_skill_work WHERE submission_id=?");
  const originalGeneration = skillWork.get(old).generation;
  const canonical = await enqueue(db, {}, { learnerId: learner, kind: 'assess', purpose: 'submission', subjectId: subject, refId: old }, start);
  db.sqlite.prepare(`INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at)
    VALUES(?,1,0,'synthetic',?)`).run(subject, start.toISOString());
  const batch = db.batch;
  let applyBatches = 0;
  t.mock.method(db, 'batch', statements => {
    if (statements[0]?.sql.includes('UPDATE ai_jobs SET apply_token=')) {
      applyBatches++;
      if (applyBatches === 1) add(154, newer, 'i5', 2);
      if (applyBatches === 2) add(156, newer, 'i4', 2);
    }
    return batch(statements);
  });
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  let calls = 0, acknowledgements = 0, leasedAttempts, workAtLease;
  const runQueue = () => consumeOpenAi({messages:[{
    body: {jobId: canonical.id}, ack: () => acknowledgements++, retry: () => assert.fail('Unexpected retry'),
  }]}, env, () => 'Synthetic assessment', async () => {
    calls++;
    const context = JSON.parse((await readJob(db, canonical.id)).context_snapshot);
    leasedAttempts = context.attempts.map(a=>a.attemptId);
    workAtLease = n(db, 'assessment_work');
    const grades = context.attempts.map(attempt=>({
      attemptId: attempt.attemptId, result: 'correct', score: 1, rubricScores: attempt.rubric.map(r=>({
        criterion: r.criterion, points: r.points, max: r.points,
      })), feedback: 'Đúng trong bài thử.', correction: attempt.answer, errors: [], checkItem: null,
    }));
    const result = {
      contract: 'assess-result/1', contextHash: context.contextHash, summary: 'Bản tóm tắt từ lượt cũ', grades,
      diagnosis: [], masteryProposals: [], errorPatternUpdates: [], reviewProposals: [], recheckDecision: null,
    };
    return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
  });
  const prepare = db.prepare;
  let observedOldEvidence = false;
  const overlap = t.mock.method(db, 'prepare', sql => {
    const statement = prepare(sql);
    if (!sql.includes('SELECT a.id,a.submission_id,a.created_at,a.activity')) return statement;
    const bind = statement.bind;
    statement.bind = (...args) => {
      const bound = bind(...args), all = bound.all;
      bound.all = async () => {
        const rows = await all();
        if (!observedOldEvidence && args[1] === 'sk_fallback') {
          observedOldEvidence = rows.results.length === 1;
          assert.equal(observedOldEvidence, true);
          await runQueue();
        }
        return rows;
      };
      return bound;
    };
    return statement;
  });
  assert.deepEqual(await recoverSubmissionSkills(db, start, 1), { refreshed: 1, failed: 0 });
  overlap.mock.restore();
  assert.equal(observedOldEvidence, true);
  assert.notEqual(skillWork.get(old).generation, originalGeneration, 'old snapshot must not acknowledge newly created work');
  const state = db.sqlite.prepare("SELECT attempts_total FROM skill_states WHERE skill_id='sk_fallback'");
  assert.equal(state.get().attempts_total, 1);
  const saved = await readJob(db, canonical.id);
  assert.equal(calls, 1);
  assert.deepEqual(leasedAttempts?.sort(), [kept, replacedAfter, replacedDuringFallback].sort());
  assert.equal(workAtLease, 0);
  assert.equal(acknowledgements, 1);
  assert.equal(saved.status, 'succeeded', saved.error);
  assert.equal(JSON.parse(saved.outcome).summary, '');
  assert.equal(applyBatches, 2, 'the first guarded transaction rolls back and the saved result is retried once');
  assert.equal(jobCount(db), 1);
  assert.equal(n(db, 'grades'), 2);
  const graded = db.sqlite.prepare('SELECT attempt_id FROM grades WHERE job_id=?').get(canonical.id);
  assert.equal(graded.attempt_id, kept);
  assert.ok(![replacedBefore,replacedAfter,replacedDuringFallback].includes(graded.attempt_id));
  assert.equal(db.sqlite.prepare("SELECT skill_id FROM submission_skill_work WHERE submission_id=?").get(old).skill_id, 'sk_fallback');
  assert.deepEqual(await recoverSkillsTick(db, start), { refreshed: 1, failed: 0 });
  assert.equal(n(db, 'submission_skill_work'), 0);
  assert.equal(state.get().attempts_total, 2);
});

test('skill recovery still applies the originating challenge when another lesson refreshed the same evidence', async t => {
  const { db, lesson } = await setup(t);
  const stamp = start.toISOString();
  const otherLesson = await insertLessonV2(db, { learnerId: learner, subjectId: subject, day: '2026-03-27', lesson: fixture });
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES('sk_challenge',?,?,'challenge','Synthetic skill','active','user',?,?)`).run(subject, learner, stamp, stamp);
  db.sqlite.prepare(`INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,skill_ids,band,status,origin,created_at,updated_at)
    VALUES('step_challenge',?,?,1,'Bài thử','Mục tiêu thử','["sk_challenge"]',2,'practising','user',?,?)`)
    .run(learner, subject, stamp, stamp);
  db.sqlite.prepare("UPDATE learning_lessons SET step_role='challenge',roadmap_step_id='step_challenge' WHERE id=?").run(lesson);
  db.sqlite.prepare(`UPDATE lesson_items SET skill_ids='["sk_challenge"]' WHERE lesson_id=?`).run(lesson);
  const submission = 'subm_challenge';
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES(?,?,?,'whole-lesson','challenge-key','challenge-hash','graded',?)`).run(submission, learner, lesson, stamp);
  const attempt = db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at,current_grade_id) VALUES(?,?,?,?,?,?,'["sk_challenge"]','transform',1,'Wir üben.',
    'none','lesson','graded','2026-03-28',?,?)`);
  const grade = db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at) VALUES(?,?,'ai',?,?,'Bài thử.',?)`);
  for (let index = 1; index <= 5; index++) {
    const attemptId = 'att_challenge_' + index, gradeId = 'gr_challenge_' + index;
    attempt.run(attemptId, submission, learner, lesson, 'i' + index, subject, stamp, gradeId);
    grade.run(gradeId, attemptId, index === 5 ? 'incorrect' : 'correct', index === 5 ? 0 : 1, stamp);
  }
  db.sqlite.prepare(`INSERT INTO submission_skill_work(submission_id,skill_id,learner_id,lesson_id,due_at)
    VALUES(?,'sk_challenge',?,?,?)`).run(submission, learner, lesson, +start/1000);
  const step = db.sqlite.prepare("SELECT status,passed_via FROM roadmap_steps WHERE id='step_challenge'");
  await recomputeSkill(db, learner, 'sk_challenge', start, otherLesson);
  assert.equal(step.get().status, 'practising');
  const revision = () => db.sqlite.prepare("SELECT revision FROM skill_states WHERE skill_id='sk_challenge'").get().revision;
  const before = revision();
  assert.deepEqual(await recoverSubmissionSkills(db, start, 1), { refreshed: 1, failed: 0 });
  assert.equal(revision(), before, 'identical evidence should keep the skill revision');
  assert.deepEqual({ ...step.get() }, { status: 'passed', passed_via: 'challenge' });
  assert.equal(n(db, 'submission_skill_work'), 0);
});

test('rollback readiness reports expired unlinked attempts without enrolling them', async t => {
  const { db, lesson, env } = await setup(t);
  const stamp = plus(start, -129601).toISOString();
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('subm_expired_legacy',?,?,'whole-lesson','legacy-key','legacy-hash','deferred',?)`).run(learner, lesson, stamp);
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at)
    VALUES('att_00000000000000000102','subm_expired_legacy',?,?,'i3',?,'[]','transform',1,'Wir möchten üben.','none','lesson','pending','2026-03-26',?)`)
    .run(learner, lesson, subject, stamp);
  const before = await db.prepare(rollbackReadiness).first();
  assert.equal(before.unclaimed_recent, 0);
  assert.equal(before.unclaimed_expired, 1);
  await recoverAssessmentHandoff(db, env, start);
  assert.equal(n(db, 'assessment_work'), 0);
  assert.equal(jobCount(db), 0);
  assert.equal(n(db, 'grades'), 0);
  const active = await enqueue(db, {}, {
    learnerId: learner, kind: 'assess', purpose: 'submission', subjectId: subject, refId: 'subm_expired_legacy',
  }, start);
  assert.ok(active.id);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('subm_newer_expired_case',?,?,'whole-lesson','newer-key','newer-hash','deferred',?)`).run(learner, lesson, start.toISOString());
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at)
    VALUES('att_00000000000000000103','subm_newer_expired_case',?,?,'i3',?,'[]','transform',2,'Wir üben.','none','lesson','pending','2026-03-28',?)`)
    .run(learner, lesson, subject, start.toISOString());
  const replaced = await db.prepare(rollbackReadiness).first();
  assert.equal(replaced.unclaimed_expired, 0);
  assert.equal(replaced.active_legacy_jobs, 1, 'an unlinked job still blocks rollback after all its attempts were replaced');
  db.sqlite.prepare("UPDATE submissions SET ai_job_id=? WHERE id='subm_expired_legacy'").run(active.id);
  db.sqlite.prepare(`INSERT INTO assessment_work(
    submission_id,learner_id,lesson_id,subject_id,needs_vision,phase,legacy_adopted,
    due_at,handoff_deadline,job_id,job_expires_at,slot)
    VALUES('subm_expired_legacy',?,?,?,0,'linked',1,?,?,?,?,1)`)
    .run(learner, lesson, subject, +start / 1000, +start / 1000 + 300, active.id, +start / 1000 + 300);
  assert.equal((await db.prepare(rollbackReadiness).first()).active_legacy_jobs, 1, 'a linked adopted job blocks rollback too');
});

test('bounded recovery tick retries a failed skill from recent saved legacy evidence', async t => {
  const { db, lesson, tick } = await setup(t, '0043');
  const stamp = plus(start, -1800).toISOString();
  const seed = db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,?,?,'active','user',?,?)`);
  seed.run('skill_legacy_a', subject, learner, 'a', 'Synthetic A', stamp, stamp);
  seed.run('skill_legacy_b', subject, learner, 'b', 'Synthetic B', stamp, stamp);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('subm_graded_legacy',?,?,'whole-lesson','legacy-key','legacy-hash','graded',?)`).run(learner, lesson, stamp);
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at)
    VALUES('att_graded_legacy','subm_graded_legacy',?,?,'i2',?,'["skill_legacy_a","skill_legacy_b"]','transform',1,'Wir üben.','none','lesson','graded','2026-03-28',?)`)
    .run(learner, lesson, subject, stamp);
  db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
    VALUES('gr_graded_legacy','att_graded_legacy','auto','correct',1,'Bài thử.',?)`).run(stamp);
  db.sqlite.prepare("UPDATE attempts SET current_grade_id='gr_graded_legacy' WHERE id='att_graded_legacy'").run();
  db.sqlite.exec(migration + tutorEvidenceMigration);
  const preparation = db.prepare;
  const failSecond = t.mock.method(db, 'prepare', sql => {
    const statement = preparation(sql);
    if (!sql.includes('st.skill_id AS state_skill')) return statement;
    const bind = statement.bind;
    statement.bind = (...args) => {
      if (args[0] === 'skill_legacy_b') throw new Error('Synthetic recovery interruption');
      return bind(...args);
    };
    return statement;
  });
  assert.deepEqual(await recoverSkillsTick(db, start), { refreshed: 1, failed: 1 });
  failSecond.mock.restore();
  assert.equal(n(db, 'skill_states'), 1);
  assert.equal(n(db, 'submission_skill_work'), 1);
  const retry = plus(start, 3600);
  tick(retry);
  assert.deepEqual(await recoverSkillsTick(db, retry), { refreshed: 1, failed: 0 });
  assert.equal(n(db, 'skill_states'), 2);
  assert.equal(n(db, 'submission_skill_work'), 0);
  assert.equal(n(db, 'attempts'), 1);
  assert.equal(n(db, 'grades'), 1);
});

test('explicit replay repairs a saved older skill without enrolling historical submissions automatically', async t => {
  const { db, lesson, submit } = await setup(t, '0043');
  const stamp = plus(start, -259200).toISOString();
  const packet = input({i2:{answer:'Wir üben.'}});
  const hash = await sha256Hex(JSON.stringify(parseSubmission(packet)));
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES('skill_old',?,?,'older','Synthetic skill','active','user',?,?)`).run(subject, learner, stamp, stamp);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('subm_old_saved',?,?,'whole-lesson',?,?,'graded',?)`).run(learner, lesson, packet.clientSubmissionId, hash, stamp);
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at)
    VALUES('att_old_saved','subm_old_saved',?,?,'i2',?,'["skill_old"]','transform',1,'Wir üben.','none','lesson','graded','2026-03-25',?)`)
    .run(learner, lesson, subject, stamp);
  db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
    VALUES('gr_old_saved','att_old_saved','auto','correct',1,'Bài thử.',?)`).run(stamp);
  db.sqlite.prepare("UPDATE attempts SET current_grade_id='gr_old_saved' WHERE id='att_old_saved'").run();
  db.sqlite.exec(migration + tutorEvidenceMigration);
  assert.deepEqual(await recoverSkillsTick(db, start), { refreshed: 0, failed: 0 });
  assert.equal(n(db, 'skill_states'), 0);
  const newer = plus(start, 60);
  await recomputeSkill(db, learner, 'skill_old', newer);
  const state = db.sqlite.prepare("SELECT evidence_hash,revision,updated_at FROM skill_states WHERE skill_id='skill_old'");
  const correctHash = state.get().evidence_hash;
  db.sqlite.prepare("UPDATE skill_states SET evidence_hash='fixture-stale' WHERE skill_id='skill_old'").run();
  assert.equal(state.get().updated_at, newer.toISOString());
  db.sqlite.exec('INSERT INTO assessment_rollback_fence(id) VALUES(1)');
  const readiness = await db.prepare(rollbackReadiness).first();
  assert.equal(readiness.skill_work, 0);
  assert.equal(readiness.skill_scan_open, 0);
  const frozenReplay = await submit(packet);
  assert.equal(frozenReplay.status, 200);
  assert.equal((await frozenReplay.json()).submission.id, 'subm_old_saved');
  assert.equal(state.get().evidence_hash, 'fixture-stale');
  assert.equal(n(db, 'submission_skill_work'), 0);
  assert.equal(db.sqlite.prepare("SELECT skill_recovery_seeded FROM submissions WHERE id='subm_old_saved'").get().skill_recovery_seeded, 0);
  db.sqlite.exec('DELETE FROM assessment_rollback_fence WHERE id=1');
  const replay = await submit(packet);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).submission.id, 'subm_old_saved');
  const recovered = state.get();
  assert.equal(recovered.evidence_hash, correctHash);
  assert.equal((await submit(packet)).status, 200);
  assert.deepEqual(state.get(), recovered);
  assert.equal(n(db, 'submission_skill_work'), 0);
  assert.equal(n(db, 'attempts'), 1);
  assert.equal(n(db, 'grades'), 1);
});

test('reopening after rollback scans new legacy evidence and recovers a large atomic pattern batch', async t => {
  const { db, lesson, tick } = await setup(t);
  await recoverSkillsTick(db, start);
  const check = () => db.prepare(rollbackReadiness).first();
  assert.equal((await check()).skill_scan_open, 0);
  db.sqlite.exec('INSERT INTO assessment_rollback_fence(id) VALUES(1)');

  // Use the previous writer's columns, so its saved attempts have no work row or seeded marker.
  const resume = plus(start, 3600);
  const stamp = resume.toISOString();
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES('skill_many_errors',?,?,'many','Synthetic skill','active','user',?,?)`).run(subject, learner, stamp, stamp);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('subm_prior_worker',?,?,'whole-lesson','legacy-key','legacy-hash','graded',?)`).run(learner, lesson, stamp);
  const writeAttempt = db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,day,created_at,current_grade_id) VALUES(?,'subm_prior_worker',?,?,'i3',?,'["skill_many_errors"]',
    'transform',?,'Wir üben.','none','lesson','graded','2026-03-28',?,?)`);
  const writeGrade = db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,errors,created_at)
    VALUES(?,?,'ai','incorrect',0,'Bài thử.',?,?)`);
  for (let attempt = 1; attempt <= 150; attempt++) {
    const attemptId = 'att_fixture_' + attempt;
    const gradeId = 'gr_fixture_' + attempt;
    const errors = Array.from({length: 4}, (_, index) => ({label: 'Lỗi ' + attempt + ' ' + index, category: 'unknown'}));
    writeAttempt.run(attemptId, learner, lesson, subject, attempt, stamp, gradeId);
    writeGrade.run(gradeId, attemptId, JSON.stringify(errors), stamp);
  }
  assert.equal(n(db, 'submission_skill_work'), 0);
  db.sqlite.exec('DELETE FROM assessment_rollback_fence WHERE id=1');
  assert.equal((await check()).skill_scan_open, 1, 'a previous transition cannot certify the next rollback');
  tick(resume);
  assert.deepEqual(await recoverSkillsTick(db, resume), { refreshed: 1, failed: 0 });
  assert.equal(n(db, 'error_patterns'), 600);
  assert.equal(n(db, 'submission_skill_work'), 0);
  await recoverSkillsTick(db, resume);
  assert.equal((await check()).skill_scan_open, 0);
  assert.equal(n(db, 'grades'), 150);
});

test('queued expiry and succeeded without grade both release the repair lock', async t => {
  const { db, env, tick, submit, reconcile } = await setup(t);
  const body = input({ i3: { answer: 'Wir möchten üben.' } });
  const first = (await (await submit(body)).json()).submission;
  await recoverAssessmentHandoff(db, env, start);
  const { job_id } = work(db, first.id);
  db.sqlite.prepare("UPDATE ai_jobs SET status='succeeded' WHERE id=?").run(job_id);
  assert.equal((await (await reconcile(body.clientSubmissionId)).json()).assessmentState, 'incomplete');
  db.sqlite.prepare("UPDATE ai_jobs SET status='leased',lease_expires_at=? WHERE id=?").run(plus(start, 1).toISOString(), job_id);
  tick(plus(start, 2));
  assert.equal((await (await reconcile(body.clientSubmissionId)).json()).assessmentState, 'grading', 'an expired lease leaves a live job');
  db.sqlite.prepare("UPDATE ai_jobs SET status='queued',expires_at=? WHERE id=?").run(plus(start, 2).toISOString(), job_id);
  const ended = await (await reconcile(body.clientSubmissionId)).json();
  assert.equal(ended.assessmentState, 'incomplete');
  assert.equal(ended.aiPending, false);
  assert.equal((await submit(input(body.answers, 1))).status, 200);
  assert.equal(jobCount(db), 1);
});

test('repair POST rechecks a job that appears after preflight and keeps the selected draft intact', async t => {
  const { db, submit, reconcile } = await setup(t);
  const original = input({ i3: { answer: 'Wir möchten üben.' } });
  const saved = (await (await submit(original)).json()).submission;
  db.sqlite.prepare("UPDATE assessment_work SET phase='stopped',due_at=NULL,reason='fixture_terminal' WHERE submission_id=?").run(saved.id);
  const updated = input({ i3: { answer: 'Wir üben noch einmal.' } }, 1);
  const originalBatch = db.batch;
  const inject = t.mock.method(db, 'batch', statements => {
    if (statements.some(statement => statement.sql.startsWith('INSERT INTO submissions'))) {
      db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,ref_id,learning_day,priority,status,
        dedupe_key,created_at,updated_at,expires_at) VALUES('job_legacy','assess','submission','on_demand',?,?,?,
          '2026-03-28',80,'queued',?,?,?,?)`).run(learner, subject, saved.id,
        'assess:submission:' + learner + ':' + saved.id, start.toISOString(), start.toISOString(), plus(start, 900).toISOString());
    }
    return originalBatch(statements);
  });
  const blocked = await submit(updated);
  inject.mock.restore();
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, 'assessment_pending');
  const current = await (await reconcile(updated.clientSubmissionId)).json();
  assert.equal(current.submission, null);
  assert.equal(current.draftRevision, 1);
  assert.deepEqual(current.draft, original.answers);
  assert.equal(n(db, 'attempts'), 1);
});
