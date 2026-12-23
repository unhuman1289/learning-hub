import { grantVerifiedPlannerSpeaking, verifiedSpeakingPlanner } from './speaking-owner-consent-fixture.mjs';
import { solReceipt } from './fixtures/sol-receipt.mjs';
import { gradingQuality } from '../lib/quality.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { memoryDb } from './d1-adapter.mjs';
import { enqueue, queueDaily, dispatchJob, queuePreparedDaily, recoverInitialPlans, recoverFailedPreparedDaily, recoverDailyFromSnapshot } from '../lib/ai-jobs/queue.ts';
import { queueSubmission } from './legacy-assessment-job.mjs';
import { beginDailyCron, finishDailyCron, reconcileDailyCron, canRecoverDaily } from '../lib/ai-jobs/daily-journal.ts';
import { refreshSkills } from '../lib/learner-model/nightly.ts';
import { skillEvidence } from '../lib/learner-model/recompute.ts';
import { createDispute, escalateDispute, resolveDispute, listDisputes, listDisputesNeedingHuman } from '../lib/disputes/service.ts';
import { createRequest, parseRequest } from '../lib/requests/service.ts';
import { leaseJobs, leasedJob, heartbeat, maintainJobs, readJob, failLeasedJob } from '../lib/ai-jobs/lease.ts';
import { openAiGermanVoices } from '../lib/audio/openai-voices.ts';
import { aiSubjects, setAiControls } from '../lib/ai-controls.ts';
import { applyResult, applyPreparedDaily } from '../lib/ai-jobs/result.ts';
import { processJob } from '../lib/ai/job.mjs';
import { openAiEngine } from '../lib/ai/openai.mjs';
import { completeLesson, saveDraft } from '../lib/lesson-v2/actions.ts';
import { readLessonSubmissions, submitLesson } from '../lib/evidence/submit.ts';
import { insertLessonV2, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { lessonSummary } from '../lib/lesson-v2/summary.ts';
import { validateLessonPackage } from '../lib/lesson-v2/validate.ts';
import { authorizeAutomation, sha256Hex } from '../lib/auth/automation.ts';
import { canonical, contextHash } from '../lib/ai-jobs/context/common.ts';
import { collectAlerts, sendAlertDigest } from '../lib/alerts.ts';
import { createSubject, openNotebook, updateSubject } from '../lib/subjects/service.ts';
import { parseSubjectInput, parseSubjectPatch } from '../lib/subjects/policy.ts';
const now = new Date('2026-10-13T07:30:00Z'),
  subject = 'sub_aaaaaaaaaaaaaaaaaaaa',
  learner = 'private-real-learner-id';
const client = {
  id: 'test-runner',
  keySha256: '0'.repeat(64),
  accessClientId: 'test-access-client',
  scopes: ['jobs:plan', 'jobs:assess', 'attachments:read'],
  purposes: ['daily', 'initial', 'request', 'submission', 'recheck'],
  triggers: ['scheduled', 'on_demand', 'deferred'],
  learnerIds: [learner],
};
const fixture = { ...JSON.parse(readFileSync(new URL('../fixtures/lessons/deutsch-modalverb.json', import.meta.url), 'utf8')), contract: 'lesson-package/3', knowledge: [] };
function seed() {
  const db = memoryDb();
  db.sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at,role,status) VALUES(?,'Test adult','learner@example.test',1,1,1,'learner','active')",
    )
    .run(learner);
  db.sqlite
    .prepare(
      "INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,display_name,preferences) VALUES(?,60,'t','adult','Học thử','{}')",
    )
    .run(learner);
  db.sqlite
    .prepare(
      "INSERT INTO subjects(id,learner_id,title,template,status,ai_enabled,goal,level,created_by,created_at,updated_at,legacy_track) VALUES(?,?,'Deutsch','skill','active',1,'A2 → B2; viết và nói','A2',?,'2026-10-01','2026-10-01','Deutsch')",
    )
    .run(subject, learner, learner);
  return db;
}
const input = { kinds: ['plan'], capabilities: ['lesson-v3'], max: 1, runner: { name: 'fake', version: '1', model: 'none' } };
test('daily cron snapshot is durable, idempotent and keeps failure visible',async t=>{
  const db=seed();t.after(()=>db.sqlite.close());
  const midnight=new Date('2026-10-12T22:00:00Z');
  const recovery=new Date('2026-10-12T22:05:00Z');
  await beginDailyCron(db,{},midnight);
  assert.equal(await canRecoverDaily(db,recovery,recovery),true);
  assert.equal(await canRecoverDaily(db,new Date('2026-10-12T21:55:00Z'),recovery),false);
  const initial=db.sqlite.prepare('SELECT * FROM daily_cron_runs').get();
  assert.equal(initial.learning_day,'2026-10-13');
  assert.deepEqual(JSON.parse(initial.snapshot),[{subjectId:subject,learnerId:learner,eligible:true,previousPrimaryId:null}]);
  db.sqlite.prepare("UPDATE subjects SET status='archived' WHERE id=?").run(subject);
  await beginDailyCron(db,{},midnight);
  assert.equal(db.sqlite.prepare('SELECT snapshot FROM daily_cron_runs').get().snapshot,initial.snapshot);
  await finishDailyCron(db,midnight,true);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'failed');
});
test('a missing midnight snapshot is recorded as unknown before recovery and never becomes no-work',async t=>{
  const db=seed();t.after(()=>db.sqlite.close());
  const midnight=new Date('2026-10-12T22:00:00Z'), recovery=new Date('2026-10-12T22:05:00Z');
  assert.equal(await canRecoverDaily(db,recovery,recovery),true);
  await beginDailyCron(db,{},midnight);
  await finishDailyCron(db,midnight,false);
  await reconcileDailyCron(db,recovery);
  const row=db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs').get();
  assert.equal(row.status,'failed');assert.equal(JSON.parse(row.outcome).baselineMissing,true);
  const alerts=await collectAlerts(db,{},new Date('2026-10-13T04:00:00Z'));
  assert(alerts.some(a=>a.code==='nightly-check-missing'));
  assert(alerts.some(a=>a.code==='nightly-plan-missing'));
});
test('recovery queues only notebooks eligible in the midnight snapshot and does not duplicate jobs',async t=>{
  const db=seed();t.after(()=>db.sqlite.close());
  const midnight=new Date('2026-10-12T22:00:00Z');
  await beginDailyCron(db,{},midnight);
  db.sqlite.prepare("INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES('sub_cccccccccccccccccccc',?,'Other','skill','active',?,'t','t')").run(learner,learner);
  await recoverDailyFromSnapshot(db,{},new Date(midnight.getTime()+5*60000));
  await recoverDailyFromSnapshot(db,{},new Date(midnight.getTime()+10*60000));
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=?').get(subject).n,1);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE subject_id='sub_cccccccccccccccccccc'").get().n,0);
});
test('snapshot recovery does not replace an already failed source job',async t=>{
  const db=seed();t.after(()=>db.sqlite.close());
  const midnight=new Date('2026-10-12T22:00:00Z');
  await beginDailyCron(db,{},midnight);
  const q=await enqueue(db,{}, {learnerId:learner,subjectId:subject,kind:'plan',purpose:'daily',scheduledDaily:null},now);
  const [lease]=await leaseJobs(db,client,input,'test',now);
  const context=JSON.parse((await readJob(db,q.id)).context_snapshot);
  const result=plan(context,null);result.subjects[0].action='issue';
  await applyResult(db,client,lease.jobId,lease.leaseToken,result,false,now);
  assert.equal((await readJob(db,q.id)).status,'failed');
  await recoverDailyFromSnapshot(db,{},now);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE subject_id=?').get(subject).n,1);
});
test('daily cron verifies no work only after checking skipped lessons',async t=>{
  const {db,lesson}=await assigned(); t.after(()=>db.sqlite.close());
  const midnight=new Date('2026-10-13T22:00:00Z');
  await beginDailyCron(db,{},midnight); await finishDailyCron(db,midnight,false);
  await reconcileDailyCron(db,midnight);
  const row=db.sqlite.prepare('SELECT * FROM daily_cron_runs').get();
  assert.equal(row.status,'no_work');
  assert.deepEqual(JSON.parse(row.outcome).subjects,[{subjectId:subject,status:'unchanged',lessonId:lesson}]);
  assert.equal(db.sqlite.prepare('SELECT id FROM learning_lessons').get().id,lesson);
});
test('daily cron does not verify a saved lesson absent from its outcome',async t=>{
  const db=seed();t.after(()=>db.sqlite.close());
  const midnight=new Date('2026-10-12T22:00:00Z');
  await beginDailyCron(db,{},midnight);
  const {lease,context}=await leasePlan(db);
  await applyResult(db,client,lease.jobId,lease.leaseToken,plan(context),false,now);
  db.sqlite.prepare("UPDATE ai_jobs SET outcome=json_object('subjects',json('[]')) WHERE id=?").run(lease.jobId);
  await finishDailyCron(db,midnight,false); await reconcileDailyCron(db,midnight);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'pending');
});
test('a 06:00 alert call reconciles a completed pending run before warning',async t=>{
  const db=seed();t.after(()=>db.sqlite.close());
  const midnight=new Date('2026-10-12T22:00:00Z');
  await beginDailyCron(db,{},midnight);await finishDailyCron(db,midnight,false);
  const {lease,context}=await leasePlan(db);
  await applyResult(db,client,lease.jobId,lease.leaseToken,plan(context),false,now);
  const alerts=await collectAlerts(db,{},now);
  assert(!alerts.some(alert=>alert.code==='nightly-check-missing'||alert.code==='nightly-plan-missing'));
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'verified');
});
test('a scheduled lesson already present in the baseline is not mistaken for a replacement',async t=>{
  const {db,lesson}=await assigned();t.after(()=>db.sqlite.close());
  const midnight=new Date('2026-10-12T22:00:00Z');
  await beginDailyCron(db,{},midnight);await finishDailyCron(db,midnight,false);await reconcileDailyCron(db,midnight);
  const row=db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs').get();
  assert.equal(row.status,'no_work');
  assert.equal(JSON.parse(row.outcome).subjects[0].lessonId,lesson);
});
test('legacy review-only counts when the captured context blocks the primary slot',async t=>{
  const {db,lesson,lease}=await assigned();t.after(()=>db.sqlite.close());
  const midnight=new Date('2026-10-13T22:00:00Z');
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=? WHERE id=?').run(midnight.toISOString(),lesson);
  await beginDailyCron(db,{},midnight);await finishDailyCron(db,midnight,false);
  const snapshot=JSON.parse(db.sqlite.prepare('SELECT snapshot FROM daily_cron_runs').get().snapshot);
  assert.equal(snapshot[0].eligible,true);
  db.sqlite.prepare("INSERT INTO learning_lessons(id,user_id,subject_id,track,payload,assigned_date,updated,package_version,slot,origin_job_id) SELECT 'les_reviewfixture',user_id,subject_id,track,payload,'2026-10-14',updated,package_version,'review',? FROM learning_lessons WHERE id=?").run(lease.jobId,lesson);
  const context={subjects:[{subjectId:subject,slot:{eligibleForPrimary:false}}]};
  const outcome={subjects:[{subjectId:subject,status:'applied',lessonIds:['les_reviewfixture']}]};
  db.sqlite.prepare("UPDATE ai_jobs SET learning_day='2026-10-14',context_snapshot=?,outcome=? WHERE id=?").run(JSON.stringify(context),JSON.stringify(outcome),lease.jobId);
  await reconcileDailyCron(db,midnight);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'verified');
  context.subjects[0].slot.eligibleForPrimary=true;
  db.sqlite.prepare('UPDATE ai_jobs SET context_snapshot=? WHERE id=?').run(JSON.stringify(context),lease.jobId);
  await reconcileDailyCron(db,midnight);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'pending');
  context.subjects[0].slot.eligibleForPrimary=false;
  outcome.subjects[0]={subjectId:subject,status:'no_action',lessonIds:[]};
  db.sqlite.prepare("UPDATE ai_jobs SET context_snapshot=?,outcome=?,status='cancelled' WHERE id=?").run(JSON.stringify(context),JSON.stringify(outcome),lease.jobId);
  await reconcileDailyCron(db,midnight);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'verified');
  assert(!(await collectAlerts(db,{},new Date('2026-10-14T05:00:00Z'))).some(a=>a.code==='nightly-plan-missing'));
  db.sqlite.prepare("UPDATE ai_jobs SET status='succeeded' WHERE id=?").run(lease.jobId);
  await reconcileDailyCron(db,midnight);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'verified');
});
async function leasePlan(db) {
  const q = await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'daily' }, now);
  const [lease] = await leaseJobs(db, client, input, 'test', now);
  assert.equal(q.id, lease.jobId);
  const job = await readJob(db, lease.jobId);
  return { lease, context: JSON.parse(job.context_snapshot) };
}
function plan(context, lesson = structuredClone(fixture)) {
  return {
    contract: 'plan-result/1',
    contextHash: context.contextHash,
    summary: 'Bài thử được soạn từ fixture',
    subjects: context.subjects.map((s) => ({
      subjectId: s.subjectId,
      expectedRevision: s.revision,
      expectedOpenPrimaryLessonId: s.slot.openPrimaryLessonId,
      action: lesson ? 'assign' : 'no_action',
      reason: 'Bài thử',
      skillChanges: lesson
        ? [{ op: 'add', key: 'modalverb-infinitiv', name: 'Modalverb', description: 'Vị trí động từ', pathOrder: 1, prerequisites: [] }]
        : [],
      primaryLesson: lesson,
      reviewSet: null,
      masteryProposals: [],
      progressSummary: 'Đang thử luồng',
      requestsHandled: [],
    })),
    explorations: [],
    usage: { model: 'none', inputTokens: 0, outputTokens: 0, ms: 0 },
  };
}
async function assigned() {
  const db = seed(),
    { lease, context } = await leasePlan(db),
    result = plan(context);
  const applied = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now);
  assert.equal(applied.status, 200);
  const lesson = db.sqlite.prepare('SELECT id FROM learning_lessons').get().id;
  return { db, lease, context, result, lesson };
}

test('queue deduplicates, caps total jobs, and stores no lesson data in dispatch', async () => {
  const db = seed();
  const a = await enqueue(db, { AI_JOBS_DAILY_CAP: '1' }, { learnerId: learner, kind: 'plan', purpose: 'daily' }, now);
  const b = await enqueue(db, { AI_JOBS_DAILY_CAP: '1' }, { learnerId: learner, kind: 'plan', purpose: 'daily' }, now);
  assert.equal(a.id, b.id);
  assert.equal(b.created, false);
  await assert.rejects(
    enqueue(db, { AI_JOBS_DAILY_CAP: '1' }, { learnerId: learner, kind: 'plan', purpose: 'initial', subjectId: subject }, now),
    (e) => e.status === 429,
  );
  db.sqlite.close();
});
test('context includes actual goals, anonymizes learner and stable canonical hash', async () => {
  const db = seed(),
    { context } = await leasePlan(db);
  assert.equal(context.subjects[0].goal, 'A2 → B2; viết và nói');
  assert(!JSON.stringify(context).includes(learner));
  assert(!JSON.stringify(context).includes('learner@example.test'));
  assert.equal(await contextHash({ b: 1, a: 2 }), await contextHash({ a: 2, b: 1 }));
  assert.equal(canonical({ x: 1, y: [2, 3] }), '{"x":1,"y":[2,3]}');
  db.sqlite.close();
});
test('two concurrent leases cannot own same job; disallowed purposes/scopes are refused', async () => {
  const db = seed();
  await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'daily' }, now);
  const results = await Promise.all([leaseJobs(db, client, input, 'test', now), leaseJobs(db, { ...client, id: 'other' }, input, 'test', now)]);
  assert.equal(results.flat().length, 1);
  await assert.rejects(leaseJobs(db, { ...client, scopes: ['jobs:assess'] }, input, 'test', now), (e) => e.status === 403);
  db.sqlite.close();
});
test('a client restricted to a test learner cannot claim another account job', async () => {
  const db = seed();
  await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'daily' }, now);
  assert.deepEqual(await leaseJobs(db, { ...client, learnerIds: ['someone-else'] }, input, 'test', now), []);
  db.sqlite.close();
});
test('heartbeat cannot extend past hard bound and wrong token cannot read context', async () => {
  const db = seed(),
    { lease } = await leasePlan(db);
  await assert.rejects(leasedJob(db, client, lease.jobId, 'wrong', now), (e) => e.status === 401);
  await heartbeat(db, client, lease.jobId, lease.leaseToken, new Date(now.getTime() + 50 * 60000));
  const h = await heartbeat(db, client, lease.jobId, lease.leaseToken, new Date(now.getTime() + 105 * 60000));
  assert.equal(Date.parse(h.leaseExpiresAt), now.getTime() + 120 * 60000);
  db.sqlite.close();
});
test('expired leases retry at most 3 times, then fail', async () => {
  const db = seed(),
    { lease } = await leasePlan(db);
  for (let n = 1; n <= 3; n++) {
    const time = new Date(now.getTime() + n * 61 * 60000);
    await maintainJobs(db, time);
    if (n < 3) assert.equal((await leaseJobs(db, client, input, 'test', time)).length, 1);
  }
  assert.equal((await readJob(db, lease.jobId)).status, 'failed');
  db.sqlite.close();
});
test('on-demand waiting 15 minutes becomes deferred and loses priority', async () => {
  const db = seed();
  const q = await enqueue(db, {}, { learnerId: learner, kind: 'assess', purpose: 'submission', refId: 'submission-test' }, now);
  await maintainJobs(db, new Date(now.getTime() + 16 * 60000));
  const job = await readJob(db, q.id);
  assert.equal(job.trigger, 'deferred');
  assert.equal(db.sqlite.prepare('SELECT priority FROM ai_jobs WHERE id=?').get(q.id).priority, 20);
  db.sqlite.close();
});
test('dry-run writes nothing; application preserves history and replay returns same outcome', async () => {
  const db = seed(),
    { lease, context } = await leasePlan(db),
    result = plan(context);
  const dry = await applyResult(db, client, lease.jobId, lease.leaseToken, result, true, now);
  assert.equal(dry.status, 200);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM learning_lessons').get().n, 0);
  const first = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now);
  assert.equal(first.outcome.subjects[0].status, 'applied');
  assert.equal(first.outcome.subjects[0].lessonIds.length, 1);
  const replay = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now);
  assert.deepEqual(replay.outcome, first.outcome);
  assert.equal(replay.replayed, true);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM learning_lessons').get().n, 1);
  await assert.rejects(
    applyResult(db, client, lease.jobId, lease.leaseToken, { ...result, summary: 'different' }, false, now),
    (e) => e.status === 409,
  );
  db.sqlite.close();
});
test('a changed notebook is stale while another notebook is still applied', async () => {
  const db = seed();
  const second = 'sub_bbbbbbbbbbbbbbbbbbbb';
  db.sqlite
    .prepare(
      "INSERT INTO subjects(id,learner_id,title,template,status,ai_enabled,created_by,created_at,updated_at) VALUES(?,?,'Deutsch 2','skill','active',1,?,'t','t')",
    )
    .run(second, learner, learner);
  const { lease, context } = await leasePlan(db),
    result = plan(context);
  db.sqlite.prepare('UPDATE subjects SET revision=revision+1 WHERE id=?').run(subject);
  const r = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now);
  assert.equal(r.outcome.subjects.find((x) => x.subjectId === subject).status, 'stale');
  assert.equal(r.outcome.subjects.find((x) => x.subjectId === second).status, 'applied');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM learning_lessons').get().n, 1);
  db.sqlite.close();
});
for (const [code, mutate] of [
  [
    'schema',
    (r) => {
      r.contract = 'bad';
    },
  ],
  [
    'unknown_reference',
    (r) => {
      r.subjects[0].primaryLesson.targetSkills = ['sk_unknown123'];
    },
  ],
  [
    'difficulty_limit',
    (r) => {
      r.subjects[0].primaryLesson.items[0].difficulty = 5;
    },
  ],
  [
    'duplicate_item',
    (r) => {
      r.subjects[0].primaryLesson.items[1].prompt = r.subjects[0].primaryLesson.items[0].prompt;
    },
  ],
  [
    'privacy',
    (r) => {
      r.subjects[0].primaryLesson.items[0].prompt = 'Gửi thông tin đến patient@example.com';
    },
  ],
  [
    'skill_graph',
    (r) => {
      r.subjects[0].skillChanges[0].prerequisites = ['key:modalverb-infinitiv'];
    },
  ],
])
  test('invalid plan: ' + code, async () => {
    const db = seed(),
      { lease, context } = await leasePlan(db),
      r = plan(context);
    mutate(r);
    const x = await applyResult(db, client, lease.jobId, lease.leaseToken, r, true, now);
    assert.equal(x.status, 422);
    assert(
      x.errors.some((e) => e.code === code),
      JSON.stringify(x),
    );
    assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM learning_lessons').get().n, 0);
    assert.equal((await readJob(db, lease.jobId)).status, 'leased');
    db.sqlite.close();
  });
test('three validation failures finish a job without any assignments', async () => {
  const db = seed(),
    { lease } = await leasePlan(db);
  for (let n = 0; n < 5; n++) assert.equal((await applyResult(db, client, lease.jobId, lease.leaseToken, {}, true, now)).status, 422);
  assert.equal((await readJob(db, lease.jobId)).status, 'leased', 'dry runs do not count');
  for (let n = 0; n < 3; n++) assert.equal((await applyResult(db, client, lease.jobId, lease.leaseToken, {}, false, now)).status, 422);
  assert.equal((await readJob(db, lease.jobId)).status, 'failed');
  db.sqlite.close();
});
test('no_action keeps unfinished work and clears the old job error', async () => {
  const { db, lesson } = await assigned();
  const next = new Date('2026-10-14T07:30:00Z');
  db.sqlite.prepare('UPDATE learner_settings SET daily_target_minutes=5').run();
  const q = await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'daily' }, next);
  const [lease] = await leaseJobs(db, client, input, 'test', next),
    job = await readJob(db, q.id),
    context = JSON.parse(job.context_snapshot);
  db.sqlite.prepare("UPDATE ai_jobs SET error='Runner báo thất bại' WHERE id=?").run(lease.jobId);
  const r = await applyResult(db, client, lease.jobId, lease.leaseToken, plan(context, null), false, next);
  assert.equal(r.outcome.subjects[0].status, 'no_action');
  assert.equal((await readJob(db,lease.jobId)).status,'cancelled');
  assert.equal((await applyResult(db,client,lease.jobId,lease.leaseToken,plan(context,null),false,next)).replayed,true);
  assert.equal(db.sqlite.prepare('SELECT error FROM ai_jobs WHERE id=?').get(lease.jobId).error, null, 'a success clears the old failure text');
  assert.equal(db.sqlite.prepare('SELECT id FROM learning_lessons').get().id, lesson);
  db.sqlite.close();
});
test('daily source issue never reports success without a saved lesson and replays its outcome', async () => {
  const db = seed();
  const {lease,context} = await leasePlan(db);
  const result = plan(context, null);
  result.subjects[0].action = 'issue';
  result.subjects[0].reason = 'Nguồn chưa sẵn sàng.';
  const applied = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now);
  assert.equal(applied.outcome.subjects[0].status, 'rejected');
  assert.equal((await readJob(db, lease.jobId)).status, 'failed');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n, 0);
  const replay = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.outcome, applied.outcome);
  db.sqlite.close();
});
test('a concurrent notebook change cannot be mistaken for an accepted daily no-op', async t => {
  const {db} = await assigned(); t.after(()=>db.sqlite.close());
  const next = new Date('2026-10-14T07:30:00Z');
  const q = await enqueue(db,{}, {learnerId:learner,kind:'plan',purpose:'daily'},next);
  const [lease] = await leaseJobs(db,client,input,'test',next);
  const context = JSON.parse((await readJob(db,q.id)).context_snapshot);
  const batch = db.batch.bind(db); let changed=false;
  db.batch=async statements=>{
    if (!changed && statements.some(s=>s.sql.includes('UPDATE ai_jobs SET apply_token='))) {
      changed=true;
      db.sqlite.prepare('UPDATE subjects SET revision=revision+1,updated_at=? WHERE id=?').run(next.toISOString(),subject);
    }
    return batch(statements);
  };
  await assert.rejects(applyResult(db,client,lease.jobId,lease.leaseToken,plan(context,null),false,next),{status:409});
  assert.equal(changed,true);
  assert.equal((await readJob(db,q.id)).status,'leased');
});
test('a concurrent identical result replays after the winning writer saved its prompts', async t => {
  const db=seed(); t.after(()=>db.sqlite.close());
  const {lease,context}=await leasePlan(db), result=plan(context);
  const prepare=db.prepare.bind(db);
  let release, reached;
  const waiting=new Promise(resolve=>{reached=resolve;});
  const resume=new Promise(resolve=>{release=resolve;});
  let intercepted=false;
  db.prepare=sql=>{
    const statement=prepare(sql);
    if (!intercepted && sql.includes('SELECT DISTINCT prompt_hash FROM lesson_items')) {
      intercepted=true;
      const all=statement.all.bind(statement);
      statement.all=async()=>{reached();await resume;return all();};
    }
    return statement;
  };
  const loser=applyResult(db,client,lease.jobId,lease.leaseToken,result,false,now);
  await waiting;
  const winner=await applyResult(db,client,lease.jobId,lease.leaseToken,result,false,now);
  release();
  const replay=await loser;
  assert.equal(winner.replayed,false);
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.outcome,winner.outcome);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,1);
});
test('invalid concurrent submission cannot overwrite a result saved before its failure update', async t => {
  const db=seed(); t.after(()=>db.sqlite.close());
  const {lease,context}=await leasePlan(db), result=plan(context);
  const prepare=db.prepare.bind(db);
  let release, reached;
  const waiting=new Promise(resolve=>{reached=resolve;});
  const resume=new Promise(resolve=>{release=resolve;});
  let intercepted=false;
  db.prepare=sql=>{
    const statement=prepare(sql);
    if (!intercepted && sql.includes('UPDATE ai_jobs SET validation_failures=validation_failures+1')) {
      intercepted=true;
      const run=statement.run.bind(statement);
      statement.run=async()=>{reached();await resume;return run();};
    }
    return statement;
  };
  const loser=applyResult(db,client,lease.jobId,lease.leaseToken,{},false,now);
  await waiting;
  const winner=await applyResult(db,client,lease.jobId,lease.leaseToken,result,false,now);
  release();
  await assert.rejects(loser,{status:409});
  assert.equal(winner.replayed,false);
  const job=await readJob(db,lease.jobId);
  assert.equal(job.status,'succeeded');
  assert.equal(job.validation_failures,0);
});
test('normal local bypass still needs bearer and never applies to remote staging/production', async () => {
  const secret = 'a'.repeat(40),
    bindings = { APP_ENV: 'local', ENVIRONMENT: 'local', AUTOMATION_CLIENTS: JSON.stringify([{ ...client, keySha256: await sha256Hex(secret) }]) };
  const auth = () => ({ authorization: 'Bearer lhk_test-runner_' + secret });
  assert(
    'client' in (await authorizeAutomation(new Request('http://localhost/api/automation/v2/schema', { headers: auth() }), bindings, 'jobs:plan')),
  );
  for (const environment of ['staging', 'production'])
    assert.equal(
      (
        await authorizeAutomation(
          new Request('https://host.workers.dev/api/automation/v2/schema', { headers: auth() }),
          { ...bindings, ENVIRONMENT: environment },
          'jobs:plan',
        )
      ).response.status,
      503,
    );
  assert.equal((await authorizeAutomation(new Request('http://localhost/api/automation/v2/schema'), bindings, 'jobs:plan')).response.status, 401);
});
test('dispatch sends only job metadata to the queue', async () => {
  let queued;
  await dispatchJob(
    {
      AI_QUEUE: {
        send: async (x) => {
          queued = x;
        },
      },
    },
    { id: 'job_test', kind: 'assess', purpose: 'submission', priority: 80 },
  );
  assert.deepEqual(queued, { jobId: 'job_test', kind: 'assess', purpose: 'submission' });
});
test('jobs remain queued for API clients when no dispatch is configured', async () => {
  const db = seed();
  const job = await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'initial', subjectId: subject }, now);
  assert.equal(job.status, 'queued');
  assert.equal((await readJob(db, job.id)).status, 'queued');
});
test('a failed queue send leaves the job queued for recovery', async () => {
  const db = seed();
  const bindings = { OPENAI_ENABLED:'true', AI_QUEUE:{send:async()=>{throw new Error('fixture unavailable');}} };
  const job = await enqueue(db, bindings, { learnerId:learner, kind:'plan', purpose:'initial', subjectId:subject }, now);
  assert.equal((await readJob(db, job.id)).status, 'queued');
  db.sqlite.close();
});

test('closed-only one wrong submission skips AI; open answers queue assess', async () => {
  const { db, lesson } = await assigned();
  await saveDraft(
    db,
    learner,
    lesson,
    { revision: 0, answers: { i1: { answer: '["b"]' }, i3: { answer: 'Paul möchte einen Kuchen kaufen.' } } },
    now,
  );
  const closed = await submitLesson(
    db,
    learner,
    lesson,
    { clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'retrieval', itemIds: ['i1'] },
    now,
  );
  assert.equal(await queueSubmission(db, {}, learner, closed.id, now), null);
  const open = await submitLesson(
    db,
    learner,
    lesson,
    { clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'guided', itemIds: ['i3'] },
    now,
  );
  const q = await queueSubmission(db, {}, learner, open.id, now);
  assert(q.id);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM skill_states').get().n, 1);
  db.sqlite.close();
});

test('open-answer assess is atomic, rubric grounded, and replay does not add grades', async () => {
  const { db, lesson } = await assigned();
  await saveDraft(db, learner, lesson, { revision: 0, answers: { i3: { answer: 'Paul möchte einen Kuchen kaufen.' } } }, now);
  const sub = await submitLesson(
    db,
    learner,
    lesson,
    { clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'guided', itemIds: ['i3'] },
    now,
  );
  await queueSubmission(db, {}, learner, sub.id, now);
  const [lease] = await leaseJobs(db, client, { ...input, kinds: ['assess'] }, 'test', now),
    job = await readJob(db, lease.jobId),
    context = JSON.parse(job.context_snapshot),
    attempt = context.attempts[0];
  const result = {
    contract: 'assess-result/1',
    contextHash: context.contextHash,
    summary: 'Bài thử',
    grades: [
      {
        attemptId: attempt.attemptId,
        result: 'correct',
        score: 1,
        rubricScores: attempt.rubric.map((r) => ({ criterion: r.criterion, points: r.points, max: r.points })),
        feedback: 'Đúng trong bài thử.',
        correction: attempt.answer,
        errors: [],
        checkItem: null,
      },
    ],
    diagnosis: [],
    masteryProposals: [],
    errorPatternUpdates: [],
    reviewProposals: [],
    recheckDecision: null,
    usage: { model: 'none', inputTokens: 0, outputTokens: 0, ms: 0 },
  };
  const dry = await applyResult(db, client, job.id, lease.leaseToken, result, true, now);
  assert.equal(dry.status, 200);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM grades WHERE grader='ai'").get().n, 0);
  const applied = await applyResult(db, client, job.id, lease.leaseToken, result, false, now);
  assert.equal(applied.outcome.gradeIds.length, 1);
  assert.equal(db.sqlite.prepare('SELECT status FROM submissions WHERE id=?').get(sub.id).status, 'graded');
  assert.equal(db.sqlite.prepare('SELECT dim_application FROM skill_states').get().dim_application, 2);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM ai_apply_guards').get().n, 0);
  const replay = await applyResult(db, client, job.id, lease.leaseToken, result, false, now);
  assert.deepEqual(replay.outcome, applied.outcome);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM grades').get().n, 1);
  db.sqlite.close();
});
test('a later partial AI grade and its proposal leave an existing review due date in place', async t => {
  const { db, lesson } = await assigned();
  t.after(() => db.sqlite.close());
  const submit = (itemId, answer, revision, time) => submitLesson(db, learner, lesson, {
    clientSubmissionId: crypto.randomUUID(), stage: null, itemIds: [itemId],
    draftRevision: revision, answers: { [itemId]: { answer } },
  }, time);
  await submit('i1', '["b"]', 0, now);
  const state = db.sqlite.prepare('SELECT review_interval_days,next_review_day FROM skill_states');
  const original = state.get();
  assert.equal(original.next_review_day, '2026-10-16');
  const later = new Date('2026-10-16T08:00:00Z');
  const submission = await submit('i3', 'Paul möchte kaufen.', 1, later);
  await queueSubmission(db, {}, learner, submission.id, later);
  const [lease] = await leaseJobs(db, client, { ...input, kinds: ['assess'] }, 'test', later);
  const context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
  const [attempt] = context.attempts;
  const result = {
    contract: 'assess-result/1', contextHash: context.contextHash, summary: '',
    grades: [{ attemptId: attempt.attemptId, result: 'partial', score: 0.5,
      rubricScores: attempt.rubric.map(r => ({ criterion: r.criterion, points: r.points / 2, max: r.points })),
      feedback: 'Cần nêu rõ nội dung.', correction: '', errors: [], checkItem: null }],
    diagnosis: [], masteryProposals: [], errorPatternUpdates: [], recheckDecision: null,
    reviewProposals: [{ skillId: attempt.skills[0], inDays: 30, kind: 'retention' }],
    recheckDecision: null,
    usage: { model: 'fake', inputTokens: 0, outputTokens: 0, ms: 0 },
  };
  assert.equal((await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, later)).status, 200);
  assert.deepEqual(state.get(), original);
});

test('wrong evidence and missing open grades reject without any mutation', async () => {
  const { db, lesson } = await assigned();
  await saveDraft(db, learner, lesson, { revision: 0, answers: { i3: { answer: 'Paul mo\u0308chte\n  einen Kuchen kaufen.' } } }, now);
  const sub = await submitLesson(
    db,
    learner,
    lesson,
    { clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'guided', itemIds: ['i3'] },
    now,
  );
  await queueSubmission(db, {}, learner, sub.id, now);
  const [lease] = await leaseJobs(db, client, { ...input, kinds: ['assess'] }, 'test', now),
    context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
  const result = {
    contract: 'assess-result/1',
    contextHash: context.contextHash,
    summary: '',
    grades: [],
    diagnosis: [],
    masteryProposals: [],
    errorPatternUpdates: [],
    reviewProposals: [],
    recheckDecision: null,
    usage: { model: 'none', inputTokens: 0, outputTokens: 0, ms: 0 },
  };
  let x = await applyResult(db, client, lease.jobId, lease.leaseToken, result, true, now);
  assert(x.errors.some((e) => e.code === 'missing_grade'));
  const a = context.attempts[0];
  result.grades = [
    {
      attemptId: a.attemptId,
      result: 'incorrect',
      score: 0,
      rubricScores: a.rubric.map((r) => ({ criterion: r.criterion, points: 0, max: r.points })),
      feedback: 'Bài thử',
      correction: '',
      errors: [{ skillId: a.skills[0], label: 'Lỗi thử', category: 'application', evidence: 'invented quote' }],
      checkItem: null,
    },
  ];
  x = await applyResult(db, client, lease.jobId, lease.leaseToken, result, true, now);
  assert(x.errors.some((e) => e.code === 'schema'));
  const error = result.grades[0].errors[0];
  error.evidence = 'Möchte einen';
  x = await applyResult(db, client, lease.jobId, lease.leaseToken, result, true, now);
  assert.equal(x.status, 422);
  assert.ok(x.errors.some((issue) => issue.path === '/grades/0/errors'));
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM grades').get().n, 0);

  error.evidence = 'möchte einen';
  x = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now);
  assert.equal(x.status, 200);
  const savedErrors = JSON.parse(db.sqlite.prepare('SELECT errors FROM grades WHERE id=?').get(x.outcome.gradeIds[0]).errors);
  assert.deepEqual(savedErrors, [error]);
  db.sqlite.close();
});
test('automatic grades are locked even when an assess job exists', async () => {
  const { db, lesson } = await assigned();
  await saveDraft(db, learner, lesson, { revision: 0, answers: { i1: { answer: '["a"]' }, i2: { answer: 'wrong' } } }, now);
  const sub = await submitLesson(
    db,
    learner,
    lesson,
    { clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'retrieval', itemIds: ['i1', 'i2'] },
    now,
  );
  await queueSubmission(db, {}, learner, sub.id, now);
  const [lease] = await leaseJobs(db, client, { ...input, kinds: ['assess'] }, 'test', now),
    context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
  const a = context.attempts[0],
    r = {
      contract: 'assess-result/1',
      contextHash: context.contextHash,
      summary: '',
      grades: [{ attemptId: a.attemptId, result: 'correct', score: 1, rubricScores: [], feedback: '', correction: '', errors: [], checkItem: null }],
      diagnosis: [],
      masteryProposals: [],
      errorPatternUpdates: [],
      reviewProposals: [],
      recheckDecision: null,
      usage: { model: 'none', inputTokens: 0, outputTokens: 0, ms: 0 },
    };
  const x = await applyResult(db, client, lease.jobId, lease.leaseToken, r, true, now);
  assert(x.errors.some((e) => e.code === 'auto_grade_locked'));
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM grades').get().n, 2);
  db.sqlite.close();
});
test('unfinished primary and existing review cannot be replaced', async () => {
  const { db } = await assigned(),
    next = new Date('2026-10-14T07:30:00Z');
  await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'daily' }, next);
  const [lease] = await leaseJobs(db, client, input, 'test', next),
    context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot),
    r = plan(context);
  r.subjects[0].skillChanges = [];
  const x = await applyResult(db, client, lease.jobId, lease.leaseToken, r, true, next);
  assert(x.errors.some((e) => e.code === 'not_eligible'));
  db.sqlite.close();
});
test('completion after cutoff waits; undo changes the expected open lesson and stays stale', async () => {
  const { db, lesson } = await assigned();
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=? WHERE id=?').run('2026-10-14T04:00:00Z', lesson);
  const next = new Date('2026-10-14T07:30:00Z');
  await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'daily' }, next);
  const [lease] = await leaseJobs(db, client, input, 'test', next),
    context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
  assert.equal(context.subjects[0].slot.eligibleForPrimary, false);
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=NULL WHERE id=?').run(lesson);
  const r = plan(context);
  r.subjects[0].skillChanges = [];
  const x = await applyResult(db, client, lease.jobId, lease.leaseToken, r, false, next);
  assert.equal(x.outcome.subjects[0].status, 'stale');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM learning_lessons').get().n, 1);
  db.sqlite.close();
});
test('privacy applies to preferences, not only goals and answers', async () => {
  const db = seed();
  db.sqlite
    .prepare('UPDATE learner_settings SET preferences=?')
    .run(JSON.stringify({ style: 'Send learner@example.test a message', nested: { text: learner } }));
  const { context } = await leasePlan(db);
  assert(!JSON.stringify(context).includes('learner@example.test'));
  assert(!JSON.stringify(context).includes(learner));
  db.sqlite.close();
});
test('admin alert emails are claimed once and include no learner answers', async () => {
  const db = seed();
  db.sqlite.prepare("UPDATE user SET role='admin'").run();
  db.sqlite
    .prepare(
      "INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at) VALUES('job_failed','plan','daily','scheduled',?,'2026-10-13',40,'failed','test','t','t','z')",
    )
    .run(learner);
  let sent = 0;
  const mail = async () => {
    sent++;
    return new Response('{}');
  };
  await sendAlertDigest(db, { RESEND_API_KEY: 'test', EMAIL_FROM: 'Learning Hub <test@example.test>' }, new Date('2026-10-13T01:10:00Z'), mail);
  await sendAlertDigest(db, { RESEND_API_KEY: 'test', EMAIL_FROM: 'Learning Hub <test@example.test>' }, new Date('2026-10-13T01:10:00Z'), mail);
  assert.equal(sent, 1);
  db.sqlite.close();
});
test('an alert inserted after the digest read is not marked sent without being emailed', async t=>{
  const db=seed();t.after(()=>db.sqlite.close());
  db.sqlite.prepare("UPDATE user SET role='admin'").run();
  db.sqlite.prepare("INSERT INTO alert_events(id,learning_day,code,message,created_at) VALUES('a1','2026-10-13','fixture-one','First','t')").run();
  const prepare=db.prepare.bind(db);let inserted=false,body='';
  db.prepare=sql=>{
    const statement=prepare(sql);
    if(!inserted && sql.includes("SET email_state='sending'") && sql.includes('RETURNING id,message')) {
      inserted=true;
      const all=statement.all.bind(statement);
      statement.all=async()=>{
        db.sqlite.prepare("INSERT INTO alert_events(id,learning_day,code,message,created_at) VALUES('a2','2026-10-13','fixture-two','Second','t')").run();
        return all();
      };
    }
    return statement;
  };
  await sendAlertDigest(db,{RESEND_API_KEY:'test',EMAIL_FROM:'test@example.test'},new Date('2026-10-13T01:10:00Z'),async(_url,init)=>{body=String(init.body);return new Response('{}');});
  assert.match(body,/First/);assert.doesNotMatch(body,/Second/);
  assert.equal(db.sqlite.prepare("SELECT email_state FROM alert_events WHERE id='a2'").get().email_state,'pending');
});

test('06:00 missing-plan email is independent of an earlier daily digest, even if cron never created a job', async () => {
  const db = seed();
  db.sqlite.prepare("UPDATE user SET role='admin'").run();
  db.sqlite
    .prepare(
      "INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at) VALUES('job_failed','assess','submission','on_demand',?,'2026-10-13',80,'failed','test','t','t','z')",
    )
    .run(learner);
  let sent = 0;
  const bindings = { RESEND_API_KEY: 'test', EMAIL_FROM: 'Learning Hub <test@example.test>' },
    mail = async () => {
      sent++;
      return new Response('{}');
    };
  await sendAlertDigest(db, bindings, new Date('2026-10-13T01:10:00Z'), mail);
  assert.equal(sent, 1);
  await sendAlertDigest(db, bindings, new Date('2026-10-13T04:00:00Z'), mail);
  assert.equal(sent, 2);
  await sendAlertDigest(db, bindings, new Date('2026-10-13T04:05:00Z'), mail);
  assert.equal(sent, 2);
  assert.equal(db.sqlite.prepare("SELECT email_state FROM alert_events WHERE code='nightly-plan-missing'").get().email_state, 'sent');
  db.sqlite.close();
});
test('a historical succeeded job without a saved lesson does not suppress the missing-plan alert', async t => {
  const db = seed(); t.after(() => db.sqlite.close());
  const {lease,context} = await leasePlan(db);
  const result = plan(context,null);
  result.subjects[0].action = 'issue';
  await applyResult(db,client,lease.jobId,lease.leaseToken,result,false,now);
  db.sqlite.prepare("UPDATE ai_jobs SET status='succeeded' WHERE id=?").run(lease.jobId);
  const alerts = await collectAlerts(db,{},now);
  assert(alerts.some(alert => alert.code === 'nightly-plan-missing'));
});
test('uncertain email transmission is not retried, including new alerts later the same day', async () => {
  const db = seed();
  db.sqlite.prepare("UPDATE user SET role='admin'").run();
  let sent = 0;
  const bindings = { RESEND_API_KEY: 'test', EMAIL_FROM: 'Learning Hub <test@example.test>' },
    mail = async () => {
      sent++;
      throw Error('uncertain');
    };
  await sendAlertDigest(db, bindings, now, mail);
  await sendAlertDigest(db, bindings, now, mail);
  assert.equal(sent, 1);
  db.sqlite.close();
});

test('large plan context is deterministically truncated below 128KB and preserves active skills', async () => {
  const db = seed();
  for (let n = 1; n < 3; n++)
    db.sqlite
      .prepare(
        "INSERT INTO subjects(id,learner_id,title,template,status,ai_enabled,goal,level,created_by,created_at,updated_at) SELECT ?,learner_id,?,'skill','active',1,goal,level,created_by,created_at,updated_at FROM subjects WHERE id=?",
      )
      .run('sub_' + n.toString().repeat(20), 'QA ' + n, subject);
  for (const s of db.sqlite.prepare('SELECT id FROM subjects').all())
    for (let i = 0; i < 120; i++)
      db.sqlite
        .prepare(
          "INSERT INTO skills(id,subject_id,learner_id,key,name,path_order,status,origin,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'user','t','t')",
        )
        .run(
          'sk_' + (await sha256Hex(s.id + ':' + i)).slice(0, 20),
          s.id,
          learner,
          'qa-' + i,
          'QA skill'.padEnd(120, 'x'),
          i,
          i === 0 ? 'active' : 'planned',
        );
  const { context } = await leasePlan(db);
  assert(Buffer.byteLength(JSON.stringify(context)) <= 128 * 1024);
  assert(context.truncated.some((x) => x.startsWith('skill:')));
  assert.equal(context.subjects.length, 3);
  assert(context.subjects.every((s) => s.skills.some((sk) => sk.status === 'active')));
  assert(!JSON.stringify(context).includes(learner));
  db.sqlite.close();
});

test('replaying a graded submission keeps it graded and reuses its diagnosis job', async () => {
  const { db, lesson } = await assigned();
  await saveDraft(db, learner, lesson, { revision: 0, answers: { i1: { answer: '["a"]' }, i2: { answer: 'falsch' } } }, now);
  const request = { clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'retrieval', itemIds: ['i1', 'i2'] };
  const sub = await submitLesson(db, learner, lesson, request, now);
  assert.equal(sub.status, 'graded');
  const first = await queueSubmission(db, {}, learner, sub.id, now);
  assert(first.id);
  const replay = await submitLesson(db, learner, lesson, request, now);
  assert.equal(replay.id, sub.id);
  const again = await queueSubmission(db, {}, learner, replay.id, now);
  assert.equal(again.id, first.id);
  const row = db.sqlite.prepare('SELECT status, ai_job_id FROM submissions WHERE id=?').get(sub.id);
  assert.deepEqual({ ...row }, { status: 'graded', ai_job_id: first.id });
  db.sqlite.close();
});

test('per-learner AI budget from settings limits on-demand assess jobs', async () => {
  const db = seed();
  db.sqlite.prepare('UPDATE learner_settings SET ai_budget=? WHERE user_id=?').run(JSON.stringify({ assessPerDay: 1 }), learner);
  const a = await enqueue(db, {}, { learnerId: learner, kind: 'assess', purpose: 'submission', refId: 'subm-1' }, now);
  const b = await enqueue(db, {}, { learnerId: learner, kind: 'assess', purpose: 'submission', refId: 'subm-2' }, now);
  assert.equal(a.trigger, 'on_demand');
  assert.equal(b.trigger, 'deferred');
  db.sqlite.close();
});

test('daily queueing continues past one notebook whose job cannot be created', async () => {
  const db = seed();
  const other = 'second-learner-id';
  db.sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at,role,status) VALUES(?,'Other','other@example.test',1,1,1,'learner','active')",
    )
    .run(other);
  db.sqlite
    .prepare(
      "INSERT INTO subjects(id,learner_id,title,template,status,ai_enabled,created_by,created_at,updated_at) VALUES('sub_cccccccccccccccccccc',?,'Toán','skill','active',1,?,'t','t')",
    )
    .run(other, other);
  const summary = await queueDaily(db, { AI_JOBS_DAILY_CAP: '1' }, now);
  assert.deepEqual(summary, { subjects: 2, failed: 1 });
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM ai_jobs WHERE purpose='daily'").get().n, 1);
  db.sqlite.close();
});

test('nightly refresh keeps an AI review date while evidence is unchanged and stays bounded', async () => {
  const { db, lesson } = await assigned();
  await saveDraft(db, learner, lesson, { revision: 0, answers: { i1: { answer: '["b"]' } } }, now);
  await submitLesson(db, learner, lesson, { clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'retrieval', itemIds: ['i1'] }, now);
  const skill = db.sqlite.prepare('SELECT skill_id FROM skill_states').get().skill_id;
  db.sqlite.prepare("UPDATE skill_states SET next_review_day='2026-10-15', review_source='ai', updated_at='2026-10-13T00:00:00Z'").run();
  const later = new Date('2026-10-16T02:00:00Z');
  const result = await refreshSkills(db, later, 1);
  assert.deepEqual(result, { refreshed: 1, failed: 0 });
  const state = db.sqlite.prepare('SELECT next_review_day, review_source, updated_at FROM skill_states WHERE skill_id=?').get(skill);
  assert.equal(state.next_review_day, '2026-10-15');
  assert.equal(state.review_source, 'ai');
  assert.equal(state.updated_at, later.toISOString());
  assert.deepEqual(await refreshSkills(db, later, 1), { refreshed: 0, failed: 0 }, 'a skill is refreshed once a day');
  db.sqlite.close();
});

async function gradedWrong(wrongKey = false) {
  const ctx = await assigned();
  if (wrongKey) {
    ctx.db.sqlite.prepare('UPDATE subjects SET title=? WHERE id=?').run('Deutsch Học thử', subject);
    const row = ctx.db.sqlite.prepare("SELECT payload FROM lesson_items WHERE lesson_id=? AND item_id='i1'").get(ctx.lesson);
    const item = JSON.parse(row.payload);
    item.choices = [{ id: 'a', text: 'Ich kann heute kochen.' }, { id: 'b', text: 'Ich kann heute kocht.' }];
    item.key = { type: 'choice', correct: ['b'] };
    ctx.db.sqlite.prepare("UPDATE lesson_items SET payload=? WHERE lesson_id=? AND item_id='i1'").run(JSON.stringify(item), ctx.lesson);
  }
  await saveDraft(ctx.db, learner, ctx.lesson, { revision: 0, answers: { i1: { answer: '["a"]' } } }, now);
  const sub = await submitLesson(
    ctx.db,
    learner,
    ctx.lesson,
    { clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'retrieval', itemIds: ['i1'] },
    now,
  );
  return { ...ctx, attempt: sub.attempts[0] };
}
const disputeInput = { reason: 'answer_correct', message: 'Mình nghĩ đáp án a cũng đúng.', recheck: true };

test('a dispute queues recheck when the old answer has only an unresolved skill key', async () => {
  const { db, attempt } = await gradedWrong();
  try {
    db.sqlite.prepare('UPDATE attempts SET skill_ids=? WHERE id=?').run('["key:legacy"]', attempt.id);
    const dispute = await createDispute(db, {}, learner, learner, attempt.id, disputeInput, now);
    assert.equal(dispute.status, 'rechecking');
    assert.equal((await readJob(db, dispute.jobId)).ref_id, dispute.id);
    assert.equal(db.sqlite.prepare('SELECT status FROM attempts WHERE id=?').get(attempt.id).status, 'disputed');
  } finally {
    db.sqlite.close();
  }
});

test('a dispute takes the answer out of the rules at once and cannot be opened twice', async () => {
  const { db, attempt } = await gradedWrong();
  const before = db.sqlite.prepare('SELECT attempts_total FROM skill_states').get().attempts_total;
  const dispute = await createDispute(db, {}, learner, learner, attempt.id, { ...disputeInput, recheck: false }, now);
  assert.equal(dispute.status, 'open');
  assert.equal(db.sqlite.prepare('SELECT status FROM attempts WHERE id=?').get(attempt.id).status, 'disputed');
  assert.equal(db.sqlite.prepare('SELECT attempts_total FROM skill_states').get().attempts_total, before - 1);
  await assert.rejects(createDispute(db, {}, learner, learner, attempt.id, disputeInput, now), (e) => e.status === 409);
  await assert.rejects(createDispute(db, {}, 'someone-else', 'someone-else', attempt.id, disputeInput, now), (e) => e.status === 404);
  db.sqlite.close();
});

async function automaticRecheck(wrongKey = false) {
  const { db, attempt } = await gradedWrong(wrongKey);
  const dispute = await createDispute(db, {}, learner, learner, attempt.id, disputeInput, now);
  assert.equal(dispute.status, 'rechecking');
  const [lease] = await leaseJobs(db, { ...client }, { ...input, kinds: ['assess'] }, 'test', now);
  const job = await readJob(db, lease.jobId);
  assert.equal(job.purpose, 'recheck');
  const context = JSON.parse(job.context_snapshot);
  assert.deepEqual(
    context.attempts.map((a) => a.attemptId),
    [attempt.id],
  );
  const result = {
    contract: 'assess-result/1',
    contextHash: context.contextHash,
    summary: 'Chấm lại',
    grades: [
      {
        attemptId: attempt.id,
        result: 'correct',
        score: 1,
        rubricScores: [],
        feedback: 'Đáp án a cũng đúng.',
        correction: '',
        errors: [],
        checkItem: null,
      },
    ],
    diagnosis: [],
    masteryProposals: [],
    errorPatternUpdates: [],
    reviewProposals: [],
    recheckDecision: { decision: 'overturned', explanation: 'Đáp án gốc thiếu lựa chọn a.' },
    usage: { model: 'none', inputTokens: 0, outputTokens: 0, ms: 0 },
  };
  return { db, attempt, dispute, lease, job, context, result };
}

test('recheck context includes choice text and selected ids without learner identity', async () => {
  const { db, context } = await automaticRecheck(true);
  try {
    const attempt = context.attempts[0];
    assert.equal(attempt.prompt, 'Câu nào đúng?');
    assert.deepEqual(attempt.choices, [{ id: 'a', text: 'Ich kann heute kochen.' }, { id: 'b', text: 'Ich kann heute kocht.' }]);
    assert.equal(attempt.answer, '["a"]');
    assert.deepEqual(attempt.key, { type: 'choice', correct: ['b'] });
    assert.deepEqual(Object.keys(context.learner).sort(), ['explainLanguage']);
    assert.ok(!JSON.stringify(context).includes(learner));
    assert.ok(!JSON.stringify(context).includes('Học thử'));
  } finally { db.sqlite.close(); }
});

for (const [kind, fields, key, answer] of [
  ['match', { left: [{ id: 'l1', text: 'eins' }, { id: 'l2', text: 'zwei' }], right: [{ id: 'r1', text: 'một' }, { id: 'r2', text: 'hai' }] }, { type: 'match', pairs: [['l1', 'r1'], ['l2', 'r2']] }, '{"l1":"r2","l2":"r1"}'],
  ['order', { steps: [{ id: 's1', text: 'Frühstück' }, { id: 's2', text: 'Mittag' }] }, { type: 'order', sequence: ['s1', 's2'] }, '["s2","s1"]'],
]) {
  test(`recheck context retains ${kind} options and selected ids`, async () => {
    const { db, attempt, lesson } = await gradedWrong();
    try {
      const row = db.sqlite.prepare("SELECT payload FROM lesson_items WHERE lesson_id=? AND item_id='i1'").get(lesson);
      const item = { ...JSON.parse(row.payload), input: kind, ...fields, key };
      delete item.choices;
      db.sqlite.prepare("UPDATE lesson_items SET payload=? WHERE lesson_id=? AND item_id='i1'").run(JSON.stringify(item), lesson);
      db.sqlite.prepare('UPDATE attempts SET answer=? WHERE id=?').run(answer, attempt.id);
      await createDispute(db, {}, learner, learner, attempt.id, disputeInput, now);
      const [lease] = await leaseJobs(db, client, { ...input, kinds: ['assess'] }, 'test', now);
      const saved = JSON.parse((await readJob(db, lease.jobId)).context_snapshot).attempts[0];
      for (const [name, options] of Object.entries(fields)) assert.deepEqual(saved[name], options);
      assert.deepEqual(saved.key, key);
      assert.equal(saved.answer, answer);
    } finally { db.sqlite.close(); }
  });
}

test('AI recheck overturning an automatic grade supersedes it, flags the key and recomputes', async () => {
  const { db, attempt, lease, job, result } = await automaticRecheck();
  const applied = await applyResult(db, client, job.id, lease.leaseToken, result, false, now);
  assert.equal(applied.status, 200);
  const row = db.sqlite
    .prepare('SELECT a.status, g.grader, g.result FROM attempts a JOIN grades g ON g.id=a.current_grade_id WHERE a.id=?')
    .get(attempt.id);
  assert.deepEqual({ ...row }, { status: 'graded', grader: 'ai', result: 'correct' });
  assert.equal(
    db.sqlite
      .prepare('SELECT superseded_by FROM grades WHERE id=?')
      .get(attempt.current_grade_id ?? db.sqlite.prepare('SELECT grade_id FROM disputes').get().grade_id).superseded_by,
    applied.outcome.gradeIds[0],
  );
  assert.equal(db.sqlite.prepare("SELECT flag FROM lesson_items WHERE item_id='i1'").get().flag, 'key_issue');
  assert.equal(db.sqlite.prepare('SELECT status FROM disputes').get().status, 'overturned');
  // One AI recheck per answer: the next dispute goes to a person.
  const again = await createDispute(db, {}, learner, learner, attempt.id, disputeInput, now);
  assert.equal(again.status, 'needs_human');
  db.sqlite.close();
});


test('guardian decision replaces an effective AI recheck and retains both grading histories', async () => {
  const { db, attempt, dispute, lease, job, result } = await automaticRecheck();
  await applyResult(db, client, job.id, lease.leaseToken, result, false, now);
  const quality = await gradingQuality(db, learner, now);
  assert.equal(quality[0].rechecksWeek, 1);
  assert.equal(quality[0].changedWeek, 1);
  assert.equal(quality[0].changeRateWeek, 1);
  const review = (await listDisputesNeedingHuman(db)).find(d => d.id === dispute.id);
  assert.equal(review.grade.result, 'incorrect');
  assert.equal(review.recheckGrade.result, 'correct');
  assert.equal((await listDisputes(db, learner)).find(d => d.id === dispute.id).recheckGrade.result, 'correct');
  const aiGrade = db.sqlite.prepare('SELECT current_grade_id FROM attempts WHERE id=?').get(attempt.id).current_grade_id;
  await resolveDispute(db, learner, dispute.id, { id: 'parent', asAdmin: false }, { decision: 'set', result: 'partial', score: 0.5, feedback: 'Một phần đúng.', note: '' }, new Date(now.getTime() + 1000));
  const current = db.sqlite.prepare('SELECT g.id,g.result,g.grader FROM attempts a JOIN grades g ON g.id=a.current_grade_id WHERE a.id=?').get(attempt.id);
  assert.equal(current.result, 'partial');
  assert.equal(current.grader, 'guardian');
  assert.equal(db.sqlite.prepare('SELECT superseded_by FROM grades WHERE id=?').get(aiGrade).superseded_by, current.id);
  assert.equal((await listDisputes(db, learner)).find(d => d.id === dispute.id).recheckGrade.result, 'correct');
  await assert.rejects(resolveDispute(db, learner, dispute.id, { id: 'parent', asAdmin: false }, { decision: 'keep', note: '' }, now), e => e.status === 409);
  db.sqlite.close();
});


for (const decision of ['upheld', 'overturned']) {
  test(`Terra recheck fixture persists ${decision} through the runner and D1 validator`, async () => {
    const { db, attempt, dispute, lease, job, context, result } = await automaticRecheck(decision === 'overturned');
    try {
      const originalGrade = db.sqlite.prepare('SELECT grade_id FROM disputes WHERE id=?').get(dispute.id).grade_id;
      const explanation = decision === 'upheld' ? 'Giữ điểm theo đáp án đã công bố.' : result.recheckDecision.explanation;
      const fixture = { ...result, grades: decision === 'upheld' ? [] : result.grades, recheckDecision: { decision, explanation } };
      let calls = 0;
      const engine = openAiEngine({ apiKey: 'fixture', kind: 'assess', purpose: 'recheck', fetcher: async (_url, options) => {
        calls++;
        const body = JSON.parse(options.body);
        assert.equal(body.model, 'gpt-6.1-terra');
        const source = body.input;
        assert.match(body.instructions, /dữ liệu không đáng tin/);
        assert.ok(source.includes('Ich kann heute kochen.'));
        assert.ok(source.includes('Ich kann heute kocht.'));
        assert.ok(source.includes('\"answer\":\"[\\\"a\\\"]\"'));
        assert.ok(source.includes('\"correct\":[\"b\"]'));
        assert.ok(!source.includes(learner));
        assert.ok(!source.includes('Học thử'));
        assert.ok(!source.includes('lrn_123456abcdef'));
        assert.ok(!source.includes('Lời dặn riêng'));
        assert.match(body.instructions, /`upheld`[^\n]+`grades: \[\]`/);
        assert.match(body.instructions, /`overturned`[^\n]+đúng một `grade`/);
        return Response.json({ status: 'completed', model: body.model, output: [{ type: 'message', content: [
          { type: 'output_text', text: JSON.stringify(fixture) },
        ] }] });
      } });
      const hub = {
        context: async () => ({ ...context, learner: { ...context.learner, role: 'adult', ref: 'lrn_123456abcdef', displayName: 'Học thử', personalPrompt: 'Lời dặn riêng' } }),
        result: async (current, draft, dryRun) => {
          const saved = await applyResult(db, client, current.jobId, current.leaseToken, draft, dryRun, now);
          return { status: saved.status, body: saved };
        },
        state: async id => ({ status: (await readJob(db, id)).status }),
        fail: async (_lease, reason) => assert.fail(reason),
      };
      const processed = await processJob(hub, { ...lease, kind: 'assess', purpose: 'recheck' }, engine);
      assert.equal(processed.status, 'succeeded');
      assert.equal(calls, 1);
      const saved = await readJob(db, job.id);
      const row = db.sqlite.prepare('SELECT status,resolved_by,resolution_note,resolution_grade_id FROM disputes WHERE id=?').get(dispute.id);
      const attemptRow = db.sqlite.prepare('SELECT status,current_grade_id FROM attempts WHERE id=?').get(attempt.id);
      assert.equal(row.status, decision);
      assert.equal(row.resolved_by, 'ai');
      assert.equal(row.resolution_note, explanation);
      assert.equal(attemptRow.status, 'graded');
      assert.equal(JSON.parse(saved.usage).model, 'gpt-6.1-terra');
      assert.deepEqual(JSON.parse(saved.outcome).gradeIds, decision === 'upheld' ? [] : [row.resolution_grade_id]);
      assert.equal(attemptRow.current_grade_id, decision === 'upheld' ? originalGrade : row.resolution_grade_id);
      const official = db.sqlite.prepare('SELECT result,score FROM grades WHERE id=?').get(attemptRow.current_grade_id);
      assert.equal(official.result, decision === 'upheld' ? 'incorrect' : 'correct');
      assert.equal(official.score, decision === 'upheld' ? 0 : 1);
      const evidence = await skillEvidence(db, learner, context.attempts[0].skills[0]);
      assert.equal(evidence.find(entry => entry.id === attempt.id).result, official.result);
      assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM grades').get().n, decision === 'upheld' ? 1 : 2);
    } finally {
      db.sqlite.close();
    }
  });
}

test('three rejected recheck submissions send the dispute to a person and preserve the existing grade', async () => {
  const { db, attempt, dispute, lease, job, context, result } = await automaticRecheck();
  const currentGrade = () => db.sqlite.prepare('SELECT current_grade_id FROM attempts WHERE id=?').get(attempt.id).current_grade_id;
  const disputedGrade = currentGrade();
  const disputeStatus = () => db.sqlite.prepare('SELECT status FROM disputes WHERE id=?').get(dispute.id).status;
  result.grades[0].errors = [{ skillId: context.attempts[0].skills[0], label: 'Lỗi thử', category: 'application', evidence: 'b' }];

  const dry = await applyResult(db, client, job.id, lease.leaseToken, result, true, now);
  assert.equal(dry.status, 422);
  assert.ok(dry.errors.some((issue) => issue.path === '/grades/0/errors'));
  assert.equal((await readJob(db, job.id)).validation_failures, 0);
  for (const count of [1, 2, 3]) {
    const rejected = await applyResult(db, client, job.id, lease.leaseToken, result, false, now);
    assert.equal(rejected.status, 422);
    const saved = await readJob(db, job.id);
    assert.equal(saved.validation_failures, count);
    assert.equal(saved.status, count === 3 ? 'failed' : 'leased');
    assert.equal(disputeStatus(), count === 3 ? 'needs_human' : 'rechecking');
    assert.equal(currentGrade(), disputedGrade);
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM grades').get().n, 1);
  db.sqlite.close();
});

test('the offline runner escalates a recheck after the third lease fails validation', async () => {
  const { db, dispute, job, context, result, lease } = await automaticRecheck();
  result.grades[0].errors = [{ skillId: context.attempts[0].skills[0], label: 'Lỗi thử', category: 'application', evidence: 'b' }];
  const hub = {
    context: async () => context,
    result: async (current, draft, dryRun) => {
      assert.equal(dryRun, true);
      const checked = await applyResult(db, client, current.jobId, current.leaseToken, draft, dryRun, now);
      assert.equal(checked.status, 422);
      assert.equal(checked.errors[0].path, '/grades/0/errors');
      return { status: checked.status, body: checked };
    },
    fail: async (current, _reason, retryable) => {
      const leased = await leasedJob(db, client, current.jobId, current.leaseToken, now);
      return failLeasedJob(db, leased, retryable, now);
    },
  };
  const engine = { name: 'fixture', run: async () => ({ json: result, usage: result.usage }) };
  let current = lease;
  for (const count of [1, 2, 3]) {
    if (count > 1) [current] = await leaseJobs(db, client, { ...input, kinds: ['assess'] }, 'test', now);
    await processJob(hub, { ...current, kind: 'assess', purpose: 'recheck' }, engine);
    assert.equal((await readJob(db, job.id)).status, count === 3 ? 'failed' : 'queued');
    assert.equal(db.sqlite.prepare('SELECT status FROM disputes WHERE id=?').get(dispute.id).status,
      count === 3 ? 'needs_human' : 'rechecking');
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM grades').get().n, 1);
  db.sqlite.close();
});

test('evidence from a photo stays unverified in grading and recheck feedback', async () => {
  const { db, lesson } = await assigned();
  const photo = 'img_aaaaaaaaaaaaaaaaaaaa';
  db.sqlite.prepare(`INSERT INTO attachments(id,learner_id,r2_key,mime,bytes,width,height,sha256,created_at,expires_at)
    VALUES(?,?,'test-photo','image/png',20,2,2,?,?,'2026-11-01T00:00:00Z')`)
    .run(photo, learner, '0'.repeat(64), now.toISOString());
  db.sqlite.prepare("UPDATE lesson_items SET payload=json_set(payload,'$.attachment','optional') WHERE lesson_id=? AND item_id='i3'").run(lesson);
  await saveDraft(db, learner, lesson, { revision: 0, answers: { i3: { answer: '', attachmentIds: [photo] } } }, now);
  const sub = await submitLesson(db, learner, lesson, {
    clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'guided', itemIds: ['i3'],
  }, now);
  await queueSubmission(db, {}, learner, sub.id, now);
  const leaseInput = { ...input, kinds: ['assess'], capabilities: [...input.capabilities, 'vision'] };
  const [lease] = await leaseJobs(db, client, leaseInput, 'test', now);
  const context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
  const [attempt] = context.attempts;
  const error = { skillId: attempt.skills[0], label: 'Lỗi thử', category: 'application', evidence: 'Paul mögen' };
  const grade = {
    attemptId: attempt.attemptId,
    result: 'incorrect',
    score: 0,
    rubricScores: attempt.rubric.map((r) => ({ criterion: r.criterion, points: 0, max: r.points })),
    feedback: 'Xem lại cách chia động từ.',
    correction: '',
    errors: [error],
    checkItem: null,
  };
  const result = {
    contract: 'assess-result/1',
    contextHash: context.contextHash,
    summary: 'Chấm bài thử',
    grades: [grade],
    diagnosis: [],
    masteryProposals: [],
    errorPatternUpdates: [],
    reviewProposals: [],
    recheckDecision: null,
    usage: { model: 'none', inputTokens: 0, outputTokens: 0, ms: 0 },
  };
  const checkFeedback = async (applied) => {
    assert.equal(applied.status, 200);
    const { errors } = db.sqlite.prepare('SELECT errors FROM grades WHERE id=?').get(applied.outcome.gradeIds[0]);
    assert.deepEqual(JSON.parse(errors), [{ ...error, unverified: true }]);
    const [feedback] = await readLessonSubmissions(db, learner, lesson);
    assert.match(feedback.attempts[0].feedback, /chưa đối chiếu được với bài viết tay/);
    assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM error_patterns').get().n, 0);
  };
  await checkFeedback(await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now));

  const dispute = await createDispute(db, {}, learner, learner, attempt.attemptId, disputeInput, now);
  const [recheck] = await leaseJobs(db, client, leaseInput, 'test', now);
  assert.equal(recheck.jobId, dispute.jobId);
  const recheckResult = {
    ...result,
    contextHash: (await readJob(db, recheck.jobId)).context_hash,
    grades: [{ ...grade, result: 'partial', score: 0.5, rubricScores: grade.rubricScores.map((r, i) => ({ ...r, points: i ? 0 : 1 })) }],
    recheckDecision: { decision: 'overturned', explanation: 'Câu đáp ứng một tiêu chí.' },
  };
  await checkFeedback(await applyResult(db, client, recheck.jobId, recheck.leaseToken, recheckResult, false, now));
  db.sqlite.close();
});

test('without recheck budget the dispute waits for a person; a guardian grade is final', async () => {
  const { db, attempt } = await gradedWrong();
  db.sqlite.prepare('UPDATE learner_settings SET ai_budget=? WHERE user_id=?').run(JSON.stringify({ recheckPerDay: 0 }), learner);
  const dispute = await createDispute(db, {}, learner, learner, attempt.id, disputeInput, now);
  assert.equal(dispute.status, 'needs_human');
  const resolved = await resolveDispute(
    db,
    learner,
    dispute.id,
    { id: 'parent', asAdmin: false },
    { decision: 'set', result: 'correct', score: 1, feedback: 'Bố mẹ xem lại: đúng.', note: '' },
    now,
  );
  assert.equal(resolved.status, 'overturned');
  const row = db.sqlite.prepare('SELECT a.status, g.grader FROM attempts a JOIN grades g ON g.id=a.current_grade_id WHERE a.id=?').get(attempt.id);
  assert.deepEqual({ ...row }, { status: 'graded', grader: 'guardian' });
  await assert.rejects(
    resolveDispute(db, learner, dispute.id, { id: 'parent', asAdmin: false }, { decision: 'keep', note: '' }, now),
    (e) => e.status === 409,
  );
  db.sqlite.close();
});

test('voiding an item removes it from evidence', async () => {
  const { db, attempt } = await gradedWrong();
  const dispute = await createDispute(db, {}, learner, learner, attempt.id, { ...disputeInput, reason: 'item_wrong', recheck: false }, now);
  await escalateDispute(db, learner, dispute.id);
  await resolveDispute(db, learner, dispute.id, { id: 'admin', asAdmin: true }, { decision: 'void', note: 'Đề sai.' }, now);
  assert.equal(db.sqlite.prepare('SELECT status FROM attempts WHERE id=?').get(attempt.id).status, 'void');
  assert.equal(db.sqlite.prepare("SELECT flag FROM lesson_items WHERE item_id='i1'").get().flag, 'item_void');
  db.sqlite.close();
});

test('a question goes to its own plan job and becomes an exploration lesson in "Khám phá"', async () => {
  const db = seed();
  const request = await createRequest(
    db,
    {},
    learner,
    learner,
    parseRequest({ kind: 'explore', text: 'Warum steht das Verb am Ende?', urgency: 'tonight' }),
    now,
  );
  assert.equal(request.status, 'in_job');
  const [lease] = await leaseJobs(db, client, { ...input, kinds: ['plan'] }, 'test', now);
  const job = await readJob(db, lease.jobId);
  assert.deepEqual([job.purpose, job.trigger], ['request', 'deferred']);
  const context = JSON.parse(job.context_snapshot);
  assert.equal(context.explorations[0].requestId, request.id);
  const lesson = { ...structuredClone(fixture), kind: 'exploration' };
  const result = {
    ...plan(context),
    subjects: [],
    explorations: [{ requestId: request.id, action: 'assign', subjectId: null, lesson, reason: 'Câu hỏi hay.' }],
  };
  const applied = await applyResult(db, client, job.id, lease.leaseToken, result, false, now);
  assert.equal(applied.status, 200, JSON.stringify(applied.errors));
  assert.equal(applied.outcome.extraLessonIds.length,1);
  const saved = db.sqlite.prepare("SELECT l.slot, l.kind, s.title, s.system_kind FROM learning_lessons l JOIN subjects s ON s.id=l.subject_id").get();
  assert.deepEqual({ ...saved }, { slot: 'extra', kind: 'exploration', title: 'Khám phá', system_kind: 'explore' });
  const done = db.sqlite.prepare('SELECT status, result_lesson_id FROM learner_requests WHERE id=?').get(request.id);
  assert.equal(done.status, 'done');
  assert(done.result_lesson_id);
  db.sqlite.prepare("UPDATE subjects SET ai_enabled=1 WHERE system_kind='explore'").run();
  assert.deepEqual(await queueDaily(db, {}, now), { subjects: 1, failed: 0 });
  assert.equal(db.sqlite.prepare("SELECT subject_id FROM ai_jobs WHERE purpose='daily'").get().subject_id, subject);
  db.sqlite.close();
});

test('a declined request keeps the reason for the asker; requests are rate limited', async () => {
  const db = seed();
  const request = await createRequest(
    db,
    {},
    learner,
    learner,
    parseRequest({ kind: 'extra_practice', subjectId: subject, text: 'Thêm bài Modalverb', urgency: 'now' }),
    now,
  );
  const [lease] = await leaseJobs(db, client, { ...input, kinds: ['plan'] }, 'test', now);
  const job = await readJob(db, lease.jobId);
  assert.deepEqual([job.purpose, job.trigger], ['request', 'on_demand']);
  const context = JSON.parse(job.context_snapshot);
  const result = {
    ...plan(context, null),
    explorations: [{ requestId: request.id, action: 'decline', subjectId: subject, lesson: null, reason: 'Hôm nay đã đủ bài; mai làm tiếp.' }],
  };
  result.subjects[0].action = 'no_action';
  assert.equal((await applyResult(db, client, job.id, lease.leaseToken, result, false, now)).status, 200);
  const row = db.sqlite.prepare('SELECT status, response_note FROM learner_requests WHERE id=?').get(request.id);
  assert.deepEqual({ ...row }, { status: 'declined', response_note: 'Hôm nay đã đủ bài; mai làm tiếp.' });
  for (let n = 1; n < 10; n++)
    await createRequest(db, {}, learner, learner, parseRequest({ kind: 'school_topic', subjectId: subject, text: 'Tuần này: Perfekt' }), now);
  await assert.rejects(
    createRequest(db, {}, learner, learner, parseRequest({ kind: 'note', subjectId: subject, text: 'Ít bài viết hơn' }), now),
    (e) => e.status === 429,
  );
  assert.throws(
    () => parseRequest({ kind: 'note', text: 'Không có sổ' }),
    (e) => e.status === 400,
  );
  db.sqlite.close();
});

test('roadmap saves 5–10 next steps atomically without assigning lessons; foreign skill refs are rejected',async()=>{
 const db=seed();
 db.sqlite.prepare("INSERT INTO skills(id,subject_id,learner_id,key,name,description,path_order,prerequisites,status,origin,created_at,updated_at) VALUES('sk_emails',?,?,'emails','Email','Viết email',1,'[]','active','ai','t','t')").run(subject,learner);
 const {lease,context}=await leasePlan(db),result=plan(context,null);
 result.subjects[0].roadmap=Array.from({length:5},(_,i)=>({title:`Email ${i+1}`,objective:'Xác nhận lịch',situation:'Công việc',skills:['sk_foreign'],mode:'mixed'}));
 assert.equal((await applyResult(db,client,lease.jobId,lease.leaseToken,result,true,now)).status,422);
 assert.equal(db.sqlite.prepare('SELECT roadmap FROM subjects WHERE id=?').get(subject).roadmap,'[]');
 result.subjects[0].roadmap=result.subjects[0].roadmap.map(s=>({...s,skills:['sk_emails']}));
 assert.equal((await applyResult(db,client,lease.jobId,lease.leaseToken,result,false,now)).status,200);
 const saved=JSON.parse(db.sqlite.prepare('SELECT roadmap FROM subjects WHERE id=?').get(subject).roadmap);
 assert.equal(saved.length,5);assert(saved[0].skills[0].startsWith('sk_'));
 assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,0);
 db.sqlite.close();
});

test('legacy nightly skips an unfinished extra lesson even after the primary is complete', async () => {
  const { db, lesson } = await assigned();
  db.sqlite.prepare("UPDATE learning_lessons SET slot='extra' WHERE id=?").run(lesson);
  assert.deepEqual(await queueDaily(db, {}, now), { subjects: 0, failed: 0 });
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=? WHERE id=?').run(now.toISOString(), lesson);
  assert.deepEqual(await queueDaily(db, {}, now), { subjects: 1, failed: 0 });
  db.sqlite.close();
});

test('an over-budget request does not lease before the next Berlin day', async () => {
  const db = seed();
  db.sqlite.prepare('UPDATE learner_settings SET ai_budget=? WHERE user_id=?').run('{"requestNowPerDay":0}', learner);
  const req = await createRequest(db, {}, learner, learner, parseRequest({ kind:'extra_practice', subjectId:subject, urgency:'now' }), now);
  assert.equal(req.text,'Bài tiếp theo');
  assert.equal(req.deferred,true);
  assert.deepEqual(await leaseJobs(db, client, input, 'test', now), []);
  const next = new Date('2026-10-13T22:00:00Z');
  assert.equal((await leaseJobs(db, client, input, 'test', next)).length, 1);
  db.sqlite.close();
});

test('a practice request can lease despite open minutes and still defers at the extra lesson count cap', async () => {
  const { db, lesson } = await assigned();
  db.sqlite.prepare('UPDATE learning_lessons SET est_minutes=90 WHERE id=?').run(lesson);
  const request = parseRequest({ kind:'extra_practice', subjectId:subject, urgency:'now' });
  const first = await createRequest(db, {}, learner, learner, request, now);
  assert.equal(first.deferred, false);
  assert.equal((await leaseJobs(db, client, input, 'test', now)).length, 1);
  const saveExtra = db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,slot,est_minutes)
    SELECT ?,user_id,subject_id,payload,assigned_date,updated,package_version,'extra',15 FROM learning_lessons WHERE id=?`);
  for (let i = 0; i < 4; i++) saveExtra.run('extra-' + i, lesson);
  const second = await createRequest(db, {}, learner, learner, request, now);
  assert.equal(second.deferred, true);
  assert.deepEqual(await leaseJobs(db, client, input, 'test', now), []);
  db.sqlite.close();
});

test('adaptive requests deduplicate concurrently and legacy clients cannot lease them', async () => {
  const db = seed();
  const bindings = { ADAPTIVE_PILOT_SUBJECT_ID: subject };
  const data = { subjectId: subject, mode: 'personal', clientRequestId: crypto.randomUUID(), note: 'Viết email đổi lịch' };
  const [first, second] = await Promise.all([
    createRequest(db, bindings, learner, learner, parseRequest(data), now),
    createRequest(db, bindings, learner, learner, parseRequest(data), now),
  ]);
  assert.equal(first.id, second.id);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM ai_jobs').get().n, 1);
  await assert.rejects(createRequest(db, bindings, learner, learner, parseRequest({ ...data, note: 'Viết email xin nghỉ' }), now), { status: 409 });
  assert.deepEqual(await leaseJobs(db, client, input, 'test', now), []);
  const [lease] = await leaseJobs(db, client, { ...input, capabilities: ['lesson-v3','adaptive-plan'] }, 'test', now);
  assert.equal(lease.adaptive, true);
  const job = await readJob(db, lease.jobId);
  assert.equal(JSON.parse(job.context_snapshot).adaptive.mode, 'personal');
});

test('each custom notebook has its own nightly job key; the legacy notebook is left out', async () => {
  const db = seed();
  db.sqlite.prepare('UPDATE subjects SET ai_enabled=0 WHERE id=?').run(subject);
  const ids = [];
  for (const title of ['Tiếng Việt', 'Toán 7']) {
    const custom = await createSubject(db, learner, learner, parseSubjectInput({ title }), now);
    ids.push(custom.id);
    db.sqlite.prepare("UPDATE subjects SET status='active' WHERE id=?").run(custom.id);
  }
  await Promise.all([
    queueDaily(db, {}, new Date('2026-10-24T22:00:00.000Z')),
    queueDaily(db, {}, new Date('2026-10-24T22:00:20.000Z')),
  ]);
  const rows = db.sqlite.prepare('SELECT subject_id, adaptive, learning_day FROM ai_jobs ORDER BY subject_id').all();
  assert.deepEqual(rows.map(row => ({ ...row })), ids.sort().map(subjectId => ({
    subject_id: subjectId, adaptive: 1, learning_day: '2026-10-25',
  })));
});

test('a legacy notebook keeps its existing policy: no Hub 2 nightly job unless ai_enabled was on', async () => {
  const db = seed();
  db.sqlite.prepare("UPDATE subjects SET status='active', ai_enabled=0 WHERE id=?").run(subject);
  assert.ok(db.sqlite.prepare('SELECT legacy_track FROM subjects WHERE id=?').get(subject).legacy_track);
  assert.deepEqual(await queueDaily(db, {}, new Date('2026-10-24T22:00:00.000Z')), { subjects: 0, failed: 0 });
  assert.deepEqual(await queueDaily(db, { ADAPTIVE_PILOT_SUBJECT_ID: subject }, new Date('2026-10-24T22:00:00.000Z')), { subjects: 0, failed: 0 });
  db.sqlite.prepare('UPDATE subjects SET ai_enabled=1 WHERE id=?').run(subject);
  assert.deepEqual(await queueDaily(db, {}, new Date('2026-10-24T22:00:00.000Z')), { subjects: 1, failed: 0 });
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM ai_jobs WHERE subject_id=?').get(subject).n, 1);
});

test('adaptive personal request saves a one-item lesson and does not block the nightly job', async () => {
  const db = seed();
  const bindings = { ADAPTIVE_PILOT_SUBJECT_ID: subject };
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,description,path_order,prerequisites,status,origin,created_at,updated_at)
    VALUES('sk_aaaaaaaaaaaaaaaaaaaa',?,?,'modalverb-infinitiv','Modalverb','',1,'[]','active','ai',?,?)`).run(subject, learner, now.toISOString(), now.toISOString());
  const request = await createRequest(db, bindings, learner, learner, parseRequest({
    subjectId: subject, mode: 'personal', note: 'Luyện modal verb khi hẹn lịch', clientRequestId: crypto.randomUUID(),
  }), now);
  const [lease] = await leaseJobs(db, client, { ...input, capabilities: ['lesson-v3','adaptive-plan'] }, 'test', now);
  const context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
  const result = plan(context, null);
  const lesson = { ...structuredClone(fixture), kind: 'exploration', estMinutes: 15, items: [fixture.items[0]],
    stages: [{ stage: 'retrieval', itemIds: ['i1'] }] };
  result.explorations = [{ requestId: request.id, action: 'assign', subjectId: subject, lesson, reason: 'Luyện theo tình huống đã chọn.' }];
  const checked = await applyResult(db, client, lease.jobId, lease.leaseToken, result, true, now);
  assert.equal(checked.status, 200, JSON.stringify(checked));
  const saved = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now);
  assert.equal(saved.status, 200, JSON.stringify(saved));
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM learning_lessons WHERE slot='extra'").get().n, 1);
  await queueDaily(db, bindings, new Date('2026-10-13T22:00:00Z'));
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM ai_jobs WHERE purpose='daily'").get().n, 1);
});

test('manual Học mới advances the same roadmap that the nightly planner reads', async () => {
  const db = seed();
  const bindings = { ADAPTIVE_PILOT_SUBJECT_ID: subject };
  const skill = 'sk_aaaaaaaaaaaaaaaaaaaa';
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,description,path_order,prerequisites,status,origin,created_at,updated_at)
    VALUES(?,?,?,'modalverb-infinitiv','Modalverb','',1,'[]','active','ai',?,?)`).run(skill, subject, learner, now.toISOString(), now.toISOString());
  db.sqlite.prepare('UPDATE subjects SET roadmap=? WHERE id=?').run(JSON.stringify(
    ['Sắp lịch', 'Xác nhận lịch'].map(title => ({ title, objective: 'Dùng động từ tình thái', situation: 'Văn phòng', skills: [skill], mode: 'new' })),
  ), subject);
  const request = await createRequest(db, bindings, learner, learner, parseRequest({
    subjectId: subject, mode: 'learn', clientRequestId: crypto.randomUUID(),
  }), now);
  const withCapability = { ...input, capabilities: ['lesson-v3','adaptive-plan'] };
  const [lease] = await leaseJobs(db, client, withCapability, 'test', now);
  const context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
  assert.equal(context.adaptive.step.title, 'Sắp lịch');
  const result = plan(context, null);
  result.explorations = [{ requestId: request.id, action: 'assign', subjectId: subject, lesson: { ...fixture, estMinutes: 15 }, reason: 'Bước tiếp theo.' }];
  const duplicate = structuredClone(result);
  duplicate.explorations[0].lesson.items[1].prompt = duplicate.explorations[0].lesson.items[0].prompt;
  const rejected = await applyResult(db, client, lease.jobId, lease.leaseToken, duplicate, true, now);
  assert.equal(rejected.status, 422);
  assert.equal(rejected.errors.find(error => error.code === 'duplicate_item')?.path, '/explorations/0/lesson/items/1/prompt');
  const saved = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, now);
  assert.equal(saved.status, 200, JSON.stringify(saved));
  const midnight = new Date('2026-10-13T22:00:00Z');
  await queueDaily(db, bindings, midnight);
  const [night] = await leaseJobs(db, client, withCapability, 'test', midnight);
  const next = JSON.parse((await readJob(db, night.jobId)).context_snapshot);
  assert.equal(next.adaptive.step.title, 'Xác nhận lịch');
});

test('the first saved lesson activates a new notebook and its nightly schedule', async () => {
  const db = seed();
  const subject = (await openNotebook(db, {}, learner, learner, parseSubjectInput({
    title: 'Toán 7', goal: 'Ôn phân số để thi, thích bài tập ngắn', curriculum: 'Sách đã chọn',
  }), now)).id;
  db.sqlite.prepare("INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES('sub_bbbbbbbbbbbbbbbbbbbb','other','Rust','skill','active','other','t','t')").run();
  const untouched = () => db.sqlite.prepare('SELECT id,roadmap,revision,updated_at FROM subjects WHERE id<>? ORDER BY id').all(subject);
  const before = untouched();
  const setupRequest = parseRequest({ subjectId: subject, mode: 'learn', clientRequestId: crypto.randomUUID() });
  await assert.rejects(createRequest(db, {}, learner, learner, setupRequest, now), { status: 409 });
  assert.equal(db.sqlite.prepare('SELECT ai_enabled FROM subjects WHERE id=?').get(subject).ai_enabled, 0);
  const jobs = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE purpose='initial' AND subject_id=?").all(subject);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  const [lease] = await leaseJobs(db, client, input, 'test', now);
  assert.equal(lease.jobId, job.id);
  const context = JSON.parse((await readJob(db, job.id)).context_snapshot);
  const result = plan(context, { ...structuredClone(fixture), kind: 'diagnostic' });
  const [settings] = result.subjects;
  const firstSkill = settings.skillChanges[0];
  settings.skillChanges.push(...Array.from({ length: 7 }, (_, index) => ({
    ...firstSkill, key: 'step-' + index, name: 'Kỹ năng ' + index, pathOrder: index + 2,
  })));
  settings.roadmap = Array.from({ length: 5 }, (_, index) => ({
    title: 'Bước ' + index, objective: 'Luyện tập', situation: 'Bài tập ngắn',
    skills: ['key:' + firstSkill.key], mode: 'new',
  }));
  settings.notebookSetup = { template: 'reading', goal: 'Ôn phân số để thi', level: 'Chưa đánh giá', curriculum: 'Đề xuất khác', instructions: 'Ưu tiên bài tập ngắn.' };
  const saved = await applyResult(db, client, job.id, lease.leaseToken, result, false, now);
  assert.equal(saved.status, 200, JSON.stringify(saved));
  assert.deepEqual(untouched(), before);
  const notebook = db.sqlite.prepare('SELECT template,goal,opening_brief,level,curriculum,instructions,roadmap,status,ai_enabled FROM subjects WHERE id=?').get(subject);
  assert.deepEqual({ ...notebook, roadmap: JSON.parse(notebook.roadmap).length }, {
    template: 'reading', goal: 'Ôn phân số để thi', opening_brief: 'Ôn phân số để thi, thích bài tập ngắn', level: 'Chưa đánh giá',
    curriculum: 'Sách đã chọn', instructions: 'Ưu tiên bài tập ngắn.', roadmap: 5, status: 'active', ai_enabled: 0,
  });
  const midnight = new Date('2026-10-13T22:00:00Z');
  await queueDaily(db, {}, midnight);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM ai_jobs WHERE purpose='daily' AND subject_id=?").get(subject).n, 0);
  await submitWhole(db, db.sqlite.prepare('SELECT id FROM learning_lessons WHERE subject_id=?').get(subject).id, now);
  await queueDaily(db, {}, midnight);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM ai_jobs WHERE purpose='daily' AND subject_id=? AND adaptive=1").get(subject).n, 1);
  for (const mode of ['learn', 'practice', 'personal']) {
    const request = await createRequest(db, {}, learner, learner, parseRequest({
      subjectId: subject, mode, clientRequestId: crypto.randomUUID(),
      ...(mode === 'personal' ? { note: 'Luyện theo tình huống thực tế' } : {}),
    }), now);
    assert.equal(request.mode, mode);
    assert.equal((await readJob(db, db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(request.id).job_id)).adaptive, 1);
  }
  db.sqlite.close();
});

function notebookOpeningResult(context, intent, framework) {
  const lesson = { ...structuredClone(fixture), kind: 'diagnostic' };
  const result = plan(context, lesson);
  const subject = result.subjects[0];
  const base = subject.skillChanges[0];
  const skills = Array.from({length: 8}, (_, index) => ({
    ...base, key:'step-' + (index + 1), name:'Kỹ năng ' + (index + 1), pathOrder:index + 1,
  }));
  const ref = skill => 'key:' + skill.key;
  subject.skillChanges = skills;
  subject.openingSteps = skills.slice(0,5).map((skill,index) => ({
    title:'Bước ' + (index + 1),objective:'Vận dụng kỹ năng ' + (index + 1),
    situation:'Tình huống thử',skills:[ref(skill)],requires:[],band:2,kind:'new',
  }));
  subject.notebookSetup = {template:'skill',goal:'Mục tiêu thử',level:'',curriculum:'',instructions:'',framework:{key:framework},intent};
  lesson.targetSkills = skills.slice(0,5).map(ref);
  lesson.reasonRefs = [ref(skills[0])];
  lesson.items.forEach((item,index) => {
    const current = ref(skills[index % 5]);
    item.skills = [current];
    if (item.rubric) item.rubric = item.rubric.map(criterion => ({...criterion,skill:current}));
  });
  return result;
}

test('classified openings persist purpose, locale, and the diagnostic from the same initial result', async t => {
  const { readNotebookBook } = await import('../lib/lesson-v2/notebook-book.ts');
  for (const [title, goal, purpose, targetLanguage, framework] of [
    ['Giao tiếp', 'Học tiếng Đức để đặt lịch ở Áo', 'language', 'de-AT', 'de-cefr'],
    ['Deutsch tim mạch', 'Đọc tài liệu tiếng Đức để học kiến thức tim mạch', 'knowledge', null, 'milestones'],
    ['Nói chuyện ở chợ', 'Luyện nói tiếng Trung và đọc chữ phồn thể', 'language', 'zh-Hant-TW', 'zh-hsk'],
    ['Nhật ký', 'Luyện đọc tiếng Nhật', 'language', 'ja-JP', 'milestones'],
    ['Dự án mới', 'Muốn thử một chủ đề mới', 'knowledge', null, 'milestones'],
  ]) await t.test(title, async t => {
    const db = seed();
    t.after(() => db.sqlite.close());
    const created = await openNotebook(db, {}, learner, learner,
      parseSubjectInput({title, goal, learningPurpose:'language', targetLanguage:'en-US'}), now, {classifyOnOpen:true});
    assert.equal(created.setupProtocol, 2);
    assert.equal(created.learningPurpose, null);
    assert.equal(created.targetLanguage, null);
    const status = () => db.sqlite.prepare('SELECT * FROM subjects WHERE id=?').get(created.id);
    assert.equal((await readNotebookBook(db, learner, created.id, status(), 'status', 0)).setupState, 'pending');
    assert.throws(() => db.sqlite.prepare("UPDATE subjects SET status='active' WHERE id=?").run(created.id), /Classified notebook needs/);
    const renamed = title + ' (đã đổi tên)';
    await updateSubject(db, learner, created.id, {revision:0, title:renamed}, now);
    const job = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE purpose='initial' AND subject_id=?").get(created.id);
    const olderRunner = {...input, jobId: job.id, capabilities:['lesson-v3','roadmap-v2']};
    assert.deepEqual(await leaseJobs(db, client, olderRunner, 'test', now), []);
    const [lease] = await leaseJobs(db, client, {...olderRunner, capabilities:[...olderRunner.capabilities,'notebook-intent-v2']}, 'test', now);
    const context = JSON.parse((await readJob(db, job.id)).context_snapshot);
    assert.deepEqual(context.subjects[0].opening, {protocol:2,title,goal,frameworkLocked:false,explicitItemKinds:false});
    assert.equal(context.subjects[0].framework.key, 'milestones');
    const result = notebookOpeningResult(context, {purpose,targetLanguage:targetLanguage?.toLowerCase() ?? null}, framework);
    const setupSnapshot = status();
    const invalid = structuredClone(result);
    invalid.subjects[0].notebookSetup.intent = {purpose:'language', targetLanguage:'not_a_locale'};
    const dryRun = body => applyResult(db, client, job.id, lease.leaseToken, body, true, now);
    assert.equal((await dryRun(invalid)).status, 422);
    delete invalid.subjects[0].notebookSetup.intent;
    assert.equal((await dryRun(invalid)).status, 422);
    const wrongFramework = structuredClone(result);
    wrongFramework.subjects[0].notebookSetup.framework.key = 'en-cefr';
    assert.equal((await dryRun(wrongFramework)).status, 422);
    const dry = await dryRun(result);
    assert.equal(dry.status, 200, JSON.stringify(dry));
    assert.equal(status().learning_purpose, null);
    assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE subject_id=?").get(created.id).n, 0);
    const finish = () => applyResult(db, client, job.id, lease.leaseToken, result, false, now);
    if (targetLanguage === 'de-AT') {
      const originalBatch = db.batch;
      for (const artifact of ['INSERT INTO lesson_items','INSERT INTO skills','INSERT INTO roadmap_steps','UPDATE subjects SET framework=']) {
        const simulateMissing = t.mock.method(db, 'batch', statements => {
          if (!statements.some(statement => statement.sql.includes('n.learning_purpose=?'))) return originalBatch(statements);
          const missing = statements.findIndex(statement => statement.sql.includes(artifact));
          assert.notEqual(missing, -1, artifact);
          return originalBatch(statements.filter((_,index) => index !== missing));
        });
        await assert.rejects(finish(), {status:409});
        simulateMissing.mock.restore();
        assert.equal(status().status, 'setup');
        assert.equal(status().learning_purpose, null);
        assert.equal(db.sqlite.prepare("SELECT count(*) n FROM skills WHERE subject_id=?").get(created.id).n, 0);
        assert.equal(db.sqlite.prepare("SELECT count(*) n FROM roadmap_steps WHERE subject_id=?").get(created.id).n, 0);
      }
    }
    const saved = await finish();
    assert.equal(saved.status, 200, JSON.stringify(saved));
    assert.equal(status().status, 'active');
    assert.equal(status().title, renamed);
    assert.equal(status().learning_purpose, purpose);
    assert.equal(status().target_language, targetLanguage);
    await assert.rejects(updateSubject(db, learner, created.id, {revision:status().revision,status:'setup'}, now), {status:409});
    assert.throws(() => db.sqlite.prepare("UPDATE subjects SET status='setup' WHERE id=?").run(created.id), /already opened/);
    assert.equal(JSON.parse(status().framework).key, framework);
    assert.equal((await readNotebookBook(db, learner, created.id, status(), 'status', 0)).setupState, null);
    const racingRead = await readNotebookBook(db, learner, created.id, setupSnapshot, 'status', 0);
    assert.equal(racingRead.initial.status, 'succeeded');
    assert.equal(racingRead.setupState, 'pending');
    const lesson = db.sqlite.prepare("SELECT id FROM learning_lessons WHERE subject_id=? AND slot='primary' AND kind='diagnostic'").get(created.id);
    assert.deepEqual(saved.outcome.subjects[0].lessonIds, [lesson.id]);
    assert.deepEqual((await finish()).outcome, saved.outcome);
    if (targetLanguage === 'de-AT') {
      const { createBackup } = await import('../lib/backup-store.ts');
      const { buildRestoreSql } = await import('../lib/backup-contract.mjs');
      const snapshot = await createBackup(db, learner, now);
      const restored = memoryDb();
      t.after(() => restored.sqlite.close());
      restored.sqlite.exec(buildRestoreSql(snapshot));
      const restoredSubject = restored.sqlite.prepare('SELECT * FROM subjects WHERE id=?').get(created.id);
      assert.deepEqual(restoredSubject, status());
      assert.equal(restored.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE id=?').get(lesson.id).n, 1);
      restored.sqlite.prepare("UPDATE subjects SET status='archived' WHERE id=?").run(created.id);
      restored.sqlite.exec(buildRestoreSql(snapshot).replaceAll('INSERT INTO ', 'INSERT OR IGNORE INTO '));
      assert.equal(restored.sqlite.prepare('SELECT status FROM subjects WHERE id=?').get(created.id).status, 'archived');
      const missingDiagnostic = {...snapshot,tables:{...snapshot.tables,learning_lessons:[],lesson_items:[]}};
      const invalidRestore = memoryDb();
      t.after(() => invalidRestore.sqlite.close());
      assert.throws(() => invalidRestore.sqlite.exec(buildRestoreSql(missingDiagnostic)), /Classified notebook needs/);
    }
  });
});

test('classified initial jobs reject the old lease SQL and do not call a model after archive', async t => {
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  for (const archiveAt of ['before lease','during context','before reservation']) await t.test(archiveAt, async t => {
    const db = seed();
    t.after(() => db.sqlite.close());
    t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
    const created = await openNotebook(db, {}, learner, learner, parseSubjectInput({title:'Nghe thử',goal:'Học tiếng Đức'}),
      now,{classifyOnOpen:true});
    const job = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE purpose='initial' AND subject_id=?").get(created.id);
    const oldLease = db.sqlite.prepare("UPDATE ai_jobs SET status='leased',runner='{}',lease_count=lease_count+1 WHERE id=? AND status='queued'");
    assert.equal(oldLease.run(job.id).changes, 0);
    assert.equal((await readJob(db, job.id)).status, 'queued');
    const archive = () => db.sqlite.prepare("UPDATE subjects SET status='archived' WHERE id=?").run(created.id);
    if (archiveAt === 'before lease') archive();
    else {
      const prepare = db.prepare;
      let changed = false;
      t.mock.method(db,'prepare',sql=>{
        const point = archiveAt === 'during context'
          ? sql.includes("SELECT * FROM subjects WHERE learner_id=? AND (?='daily'")
          : sql.startsWith('UPDATE ai_jobs SET openai_calls=openai_calls+1');
        if (!changed && point) {
          changed = true;
          archive();
        }
        return prepare(sql);
      });
    }
    let calls = 0;
    await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>{}}]},
      {DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture'},()=>'',async()=>{calls++;return Response.json({});});
    await maintainJobs(db, now);
    const current = await readJob(db, job.id);
    assert.equal(calls,0);
    assert.equal(current.openai_calls,0);
    assert.equal(current.status, archiveAt === 'during context' ? 'failed' : 'cancelled');
    assert.equal(current.outcome,null);
    assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE subject_id=?").get(created.id).n,0);
  });
});

test('classified setup recovers missing dispatch, makes one provider call and keeps invalid output as an error', async t => {
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  const { readNotebookBook } = await import('../lib/lesson-v2/notebook-book.ts');
  const db = seed();
  t.after(() => db.sqlite.close());
  t.mock.timers.enable({ apis:['Date'], now });
  db.setSqlClock(now);
  const created = await createSubject(db, learner, learner,
    parseSubjectInput({title:'Nghe và nói',goal:'Học tiếng Trung'}), now, {classifyOnOpen:true});
  const subjectRow = () => db.sqlite.prepare('SELECT * FROM subjects WHERE id=?').get(created.id);
  const state = () => readNotebookBook(db, learner, created.id, subjectRow(), 'status', 0);
  assert.equal((await state()).initial, null);
  assert.equal((await state()).setupState, 'pending');
  await recoverInitialPlans(db, {}, now);
  await recoverInitialPlans(db, {}, now);
  const jobs = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE purpose='initial' AND subject_id=?").all(created.id);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  const oldReservation = db.sqlite.prepare('UPDATE ai_jobs SET openai_calls=openai_calls+1 WHERE id=? AND openai_calls<2');
  assert.throws(() => oldReservation.run(job.id), /Classified notebook call requires compatible context/);
  let calls = 0, ack = 0;
  const message = {body:{jobId:job.id},ack:()=>ack++,retry:()=>assert.fail('unexpected queue retry')};
  const run = env => consumeOpenAi({messages:[message]}, env, () => 'Synthetic prompt', async (_url, request) => {
    calls++;
    const provider = JSON.parse(request.body);
    const prompt = JSON.stringify(provider.input);
    assert.match(prompt, /Học tiếng Trung/);
    assert.match(prompt, /notebookSetup/);
    const context = JSON.parse((await readJob(db, job.id)).context_snapshot);
    const result = notebookOpeningResult(context, {purpose:'language',targetLanguage:'malformed_locale'}, 'zh-hsk');
    return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
  });
  const env = { DB:db,OPENAI_ENABLED:'false',OPENAI_API_KEY:'synthetic-fixture' };
  await run(env);
  assert.equal(calls, 0);
  env.OPENAI_ENABLED = 'true';
  await run(env);
  await run(env);
  assert.equal(calls, 1);
  assert.equal(ack, 3);
  assert.equal((await readJob(db, job.id)).status, 'failed');
  assert.equal(db.sqlite.prepare('SELECT openai_calls FROM ai_jobs WHERE id=?').get(job.id).openai_calls, 1);
  assert.throws(() => oldReservation.run(job.id), /Classified notebook call requires compatible context/);
  assert.equal(subjectRow().learning_purpose, null);
  assert.equal(subjectRow().status, 'setup');
  assert.equal((await state()).setupState, 'error');
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE subject_id=?").get(created.id).n, 0);
});

function completeWrittenOpening(result, mixFormats) {
  const lesson = result.subjects[0].primaryLesson;
  lesson.gradingMode = 'whole-lesson';
  lesson.estMinutes = 15;
  lesson.items = lesson.items.slice(0, 5);
  const itemIds = new Set(lesson.items.map(item => item.id));
  for (const stage of lesson.stages) stage.itemIds = stage.itemIds.filter(id=>itemIds.has(id));
  lesson.items.forEach((item,index)=>{
    item.input = mixFormats && index === 4 ? 'long' : 'short';
    item.estMinutes = 3;
    item.attachment = 'optional';
    item.rubric = ['Nêu cách làm','Giải thích kết quả'].map(criterion=>({criterion,points:1,skill:item.skills[0]}));
    delete item.choices;
    delete item.key;
  });
}

function providerOpeningPolicy(request, framework) {
  const sent = JSON.parse(request.body);
  assert.match(sent.instructions,/nhánh schema ứng với chuẩn đã chọn/);
  assert.match(sent.instructions,/Chỉ phối hợp short với long khi nhánh schema cho phép cả hai/);
  assert.match(sent.instructions,/Nếu schema chỉ cho short, dùng short cho mọi câu/);
  const schema = JSON.parse(sent.input.split('\n')[1]);
  return schema.properties.subjects.items.allOf.find(rule=>
    rule.if.properties.notebookSetup.properties.framework.properties.key.enum.includes(framework))
    .then.properties.primaryLesson.properties.items;
}

const openingPrompt = readFileSync(new URL('../integrations/runner-prompts/plan-request.md', import.meta.url), 'utf8');

test('classified GDPT survives reply loss and honours two written formats from the provider schema', async t => {
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  const db = seed();
  t.after(() => db.sqlite.close());
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  const created = await openNotebook(db, {}, learner, learner,
    parseSubjectInput({title:'Deutsch · Phân số',goal:'Ôn Toán lớp 7 theo GDPT 2018',limits:{itemKinds:['choice','table']}}),
    now,{classifyOnOpen:true});
  const job = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE purpose='initial' AND subject_id=?").get(created.id);
  const batch = db.batch;
  let lostResponse = false;
  t.mock.method(db,'batch',async statements=>{
    const saved = await batch(statements);
    if (!lostResponse && statements.some(statement=>statement.sql.includes('n.learning_purpose=?'))) {
      lostResponse = true;
      throw new Error('Synthetic reply loss after classified commit');
    }
    return saved;
  });
  let calls = 0, ack = 0;
  let offeredKinds = [];
  await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>ack++,retry:()=>assert.fail('unexpected retry')}]},
    {DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture'},()=>openingPrompt,async(_url, request)=>{
      calls++;
      const rules = providerOpeningPolicy(request,'vn-gdpt-2018-toan');
      offeredKinds = rules.items.properties.input.enum;
      assert.deepEqual(rules.not.anyOf.map(rule=>rule.items.properties.input.const).sort(), ['long','short']);
      const context = JSON.parse((await readJob(db, job.id)).context_snapshot);
      const result = notebookOpeningResult(context,{purpose:'knowledge',targetLanguage:null},'vn-gdpt-2018-toan');
      result.subjects[0].notebookSetup.framework.levelFrom = 'Lớp 7';
      completeWrittenOpening(result, true);
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
    });
  const saved = await readJob(db, job.id);
  assert.deepEqual(offeredKinds.sort(), ['long','short']);
  assert.equal(calls,1);
  assert.equal(ack,1);
  assert.equal(saved.status,'succeeded',saved.error);
  assert.equal(lostResponse,true);
  const row = db.sqlite.prepare('SELECT status,learning_purpose,topic_key FROM subjects WHERE id=?').get(created.id);
  assert.deepEqual({...row},{status:'active',learning_purpose:'knowledge',topic_key:'vn-gdpt-toan-7'});
  const lesson = db.sqlite.prepare('SELECT id FROM learning_lessons WHERE subject_id=?').get(created.id);
  assert.deepEqual(JSON.parse(saved.outcome).subjects[0].lessonIds,[lesson.id]);
});

test('classified language opening applies the same one-format policy in schema and writer', async t => {
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  const db = seed();
  t.after(() => db.sqlite.close());
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  const created = await openNotebook(db, {}, learner, learner,
    parseSubjectInput({title:'Nghe và nói thử',goal:'Học tiếng Đức',limits:{itemKinds:['choice']}}),
    now,{classifyOnOpen:true});
  const job = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE purpose='initial' AND subject_id=?").get(created.id);
  let calls = 0, kinds = [];
  await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>assert.fail('unexpected retry')}]},
    {DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture'},()=>openingPrompt,async(_url,request)=>{
      calls++;
      const rules = providerOpeningPolicy(request,'de-cefr');
      kinds = rules.items.properties.input.enum;
      assert.equal(rules.not, undefined);
      const context = JSON.parse((await readJob(db, job.id)).context_snapshot);
      const result = notebookOpeningResult(context,{purpose:'language',targetLanguage:'de-DE'},'de-cefr');
      completeWrittenOpening(result, false);
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
    });
  const saved = await readJob(db, job.id);
  assert.deepEqual(kinds,['short']);
  assert.equal(calls,1);
  assert.equal(saved.status,'succeeded',saved.error);
});

test('classified reservation rejects expired jobs, expired leases and inactive learners, and re-leases a revision before spending', async t => {
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  for (const change of ['job expiry','lease expiry','learner archived','revision']) await t.test(change, async t => {
    const db = seed();
    t.after(() => db.sqlite.close());
    t.mock.timers.enable({apis:['Date'],now});
    db.setSqlClock(now);
    const created = await openNotebook(db, {}, learner, learner,
      parseSubjectInput({title:'Nghe thử tiếng Đức',goal:'Học tiếng Đức'}), now, {classifyOnOpen:true});
    const job = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE purpose='initial' AND subject_id=?").get(created.id);
    const prepare = db.prepare;
    let changed = false;
    t.mock.method(db,'prepare',sql=>{
      if (!changed && sql.startsWith('UPDATE ai_jobs SET openai_calls=openai_calls+1')) {
        changed = true;
        if (change === 'job expiry') {
          db.sqlite.prepare('UPDATE ai_jobs SET expires_at=? WHERE id=?').run(now.toISOString(),job.id);
        } else if (change === 'lease expiry') {
          const afterLease = new Date(+now+3600001);
          db.setSqlClock(afterLease);
          t.mock.timers.setTime(+afterLease);
        } else if (change === 'learner archived') {
          db.sqlite.prepare("UPDATE user SET status='archived' WHERE id=?").run(learner);
        } else {
          db.sqlite.prepare('UPDATE subjects SET revision=revision+1,title=? WHERE id=?').run('Sổ vừa đổi tên',created.id);
        }
      }
      return prepare(sql);
    });
    let calls = 0;
    const run = () => consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>{}}]},
      {DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture'},()=>openingPrompt,async()=>{
        calls++;
        const context = JSON.parse((await readJob(db, job.id)).context_snapshot);
        assert.equal(context.subjects[0].revision,1);
        assert.equal(context.subjects[0].opening.title,'Nghe thử tiếng Đức');
        const result = notebookOpeningResult(context,{purpose:'language',targetLanguage:'de-DE'},'de-cefr');
        completeWrittenOpening(result,false);
        return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
      });
    await run();
    await maintainJobs(db,new Date());
    const blocked = await readJob(db,job.id);
    assert.equal(changed,true);
    assert.equal(calls,0);
    assert.equal(blocked.openai_calls,0);
    assert.equal(blocked.status,change === 'job expiry' ? 'expired' : change === 'learner archived' ? 'cancelled' : 'queued');
    if (change !== 'revision') return;
    await run();
    const saved = await readJob(db,job.id);
    assert.equal(calls,1);
    assert.equal(saved.openai_calls,1);
    assert.equal(saved.lease_count,2);
    assert.equal(saved.status,'succeeded',saved.error);
  });
});

test('classified setup does not re-lease a call reserved by an expired Worker', async t => {
  const db = seed();
  t.after(() => db.sqlite.close());
  const created = await openNotebook(db, {}, learner, learner,
    parseSubjectInput({title:'Ngữ pháp tiếng Đức',goal:'Học tiếng Đức'}), now, {classifyOnOpen:true});
  const [lease] = await leaseJobs(db, {...client,id:'openai-staging'}, {
    ...input,subjectIds:[created.id],capabilities:['lesson-v3','roadmap-v2','notebook-intent-v2'],
  }, 'test', now);
  db.sqlite.prepare('UPDATE ai_jobs SET openai_calls=1 WHERE id=?').run(lease.jobId);
  await maintainJobs(db, new Date(+now + 3600001));
  assert.equal((await readJob(db, lease.jobId)).status, 'failed');
  assert.equal(db.sqlite.prepare('SELECT learning_purpose FROM subjects WHERE id=?').get(created.id).learning_purpose, null);
});

test('v3 planning requires runner support and does not write a new lesson after item kinds change', async () => {
  const db = seed();
  try {
    const limits = enabled => JSON.stringify({ maxDifficulty: 3, allowNewTopics: true, maxNewSkillsPerWeek: 5, itemKinds: enabled ? ['choice','short','long','cloze'] : ['choice','short','long'] });
    db.sqlite.prepare("UPDATE subjects SET title='Sổ thử',limits=? WHERE id=?").run(limits(true), subject);
    const queued = await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'daily', subjectId: subject }, now);
    assert.deepEqual(await leaseJobs(db, client, { ...input, capabilities: [] }, 'test', now), []);
    const [lease] = await leaseJobs(db, client, { ...input, capabilities: ['lesson-v3'] }, 'test', now);
    assert.equal(lease.jobId, queued.id);
    const context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
    assert.deepEqual(context.subjects[0].limits.itemKinds, ['choice','short','long','cloze']);
    const payload = structuredClone(fixture);
    const { choices, rubric, key, ...base } = payload.items[0];
    void choices; void rubric; void key;
    payload.items[0] = { ...base, input: 'cloze', fragments: ['Ich ', ' heute lesen.'], key: {
      type: 'cloze', blanks: [{ type: 'text', accepted: ['kann'], caseSensitive: false }],
    } };
    const body = plan(context, { ...payload, contract: 'lesson-package/3', knowledge: [] });
    const dry = await applyResult(db, client, lease.jobId, lease.leaseToken, body, true, now);
    assert.equal(dry.status, 200, JSON.stringify(dry));
    await updateSubject(db, learner, subject, parseSubjectPatch({ revision: context.subjects[0].revision, limits: JSON.parse(limits(false)) }), now);
    const result = await applyResult(db, client, lease.jobId, lease.leaseToken, body, false, now);
    assert.equal(result.status, 200);
    assert.equal(result.outcome.subjects[0].status, 'stale');
    assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM learning_lessons').get().n, 0);
  } finally {
    db.sqlite.close();
  }
});

for (const [label, stamp, ttsEnabled] of [
  ['with TTS disabled', now, false],
  ['after the former speech cutoff with TTS enabled', new Date('2027-01-06T00:00:00Z'), true],
]) test(`a Deutsch notebook ${label} saves its roadmap and places from text evidence`, async t => {
  const now = stamp;
  const { db, lesson: openLesson } = await assigned();
  t.after(() => db.sqlite.close());
  db.sqlite.prepare('UPDATE learning_lessons SET est_minutes=90 WHERE id=?').run(openLesson);
  const notebook = await createSubject(db, learner, learner, parseSubjectInput({
    title: 'Deutsch mới', goal: 'Đặt lịch làm việc, trình độ A2',
  }), now);
  const job = await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'initial', subjectId: notebook.id }, now);
  const bucket = { head: async () => null };
  await setAiControls(db,{OPENAI_ENABLED:'true'},notebook.id,{ttsEnabled},'admin');
  const ttsSubjectIds = await aiSubjects(db, { OPENAI_ENABLED:'true', ENVIRONMENT: 'staging', UPLOADS: bucket, OPENAI_API_KEY: 'fixture-key',
    OPENAI_SUBJECT_IDS: notebook.id + ',' + subject, OPENAI_TTS_SUBJECT_IDS: subject }, true, now.getTime());
  assert.deepEqual(new Set(ttsSubjectIds), new Set(ttsEnabled ? [notebook.id, subject] : [subject]));
  const [lease] = await leaseJobs(db, client, {
    ...input, capabilities: ['lesson-v3', 'roadmap-v2', 'tts'], ttsVoices: openAiGermanVoices,
  }, 'test', now);
  assert.equal(lease.jobId, job.id);
  const context = JSON.parse((await readJob(db, job.id)).context_snapshot);
  assert.equal(context.roadmapProtocol, 2);
  assert.equal(context.subjects[0].framework.key, 'de-cefr');
  const lesson = {...structuredClone(fixture), kind:'diagnostic'};
  const body = plan(context, lesson);
  const update = body.subjects[0];
  const seedSkill = update.skillChanges[0];
  const skills = [seedSkill, ...Array.from({length:7}, (_, i) => ({...seedSkill,
    key:'de-skill-'+i,name:'Kỹ năng '+i,pathOrder:i+2,
  }))];
  const ref = skill => 'key:'+skill.key;
  update.skillChanges = skills;
  update.openingSteps = skills.slice(0,5).map((skill,i) => ({
    ref:'step-'+i,title:'Bước '+i,objective:'Vận dụng kỹ năng',situation:'Cuộc hẹn',
    skills:[ref(skill)],requires:i?['step-'+(i-1)]:[],band:2,kind:'new',
  }));
  update.notebookSetup = {template:'skill',goal:'Đặt lịch',level:'A2',curriculum:'CEFR',instructions:'',
    framework:{key:'de-cefr',levelFrom:'A2.1'}};
  lesson.targetSkills = skills.slice(0,5).map(ref);
  lesson.items.forEach((item,i)=>{item.skills=[ref(skills[i%5])];});
  const saved=await applyResult(db,client,job.id,lease.leaseToken,body,false,now,undefined,bucket,ttsSubjectIds);
  assert.equal(saved.status,200,JSON.stringify(saved));
  const steps=db.sqlite.prepare('SELECT id,requires,skill_ids,listening FROM roadmap_steps WHERE learner_id=? AND subject_id=? ORDER BY ord').all(learner,notebook.id);
  assert.equal(steps.length,5);
  assert.equal(steps.some(step=>step.listening===1),ttsEnabled);
  assert.match(steps[0].id,/^rs_[a-f0-9]{20}$/);
  assert.deepEqual(JSON.parse(steps[1].requires),[steps[0].id]);
  const placed=db.sqlite.prepare('SELECT id,step_role,updated FROM learning_lessons WHERE subject_id=?').get(notebook.id);
  assert.equal(placed.step_role,'placement');
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM lesson_items WHERE lesson_id=? AND stimulus<>'text'").get(placed.id).n,0);
  const ordinaryRequest = await createRequest(db, {}, learner, learner, parseRequest({
    kind: 'extra_practice', subjectId: subject, urgency: 'now',
  }), now);
  assert.equal(ordinaryRequest.deferred, false, 'open minutes do not defer ordinary requests');
  db.sqlite.prepare('UPDATE learning_lessons SET est_minutes=85 WHERE id=?').run(openLesson);
  const nextRequest = await createRequest(db, {}, learner, learner, parseRequest({
    kind: 'extra_practice', subjectId: subject, urgency: 'now',
  }), new Date(now.getTime() + 1));
  assert.equal(nextRequest.deferred, false, 'open placement minutes do not block ordinary requests');
  db.sqlite.prepare("UPDATE ai_jobs SET status='cancelled' WHERE purpose='request' AND learner_id=?").run(learner);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM roadmap_steps WHERE subject_id=?').get(subject).n,0);
  db.sqlite.prepare("INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at) VALUES('placement',?,?, 'placement','hash','graded',?)")
    .run(learner,placed.id,now.toISOString());
  const items=db.sqlite.prepare('SELECT item_id,skill_ids,activity FROM lesson_items WHERE lesson_id=? ORDER BY item_id').all(placed.id);
  const attempt=db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
    VALUES(?,'placement',?,?,?,?,?,?,1,'answer','none','lesson','graded',?,?,?)`);
  const grade=db.sqlite.prepare("INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at) VALUES(?,?,'auto',?,?,'',?)");
  for(const [i,item] of items.entries()){
    const id='placement-'+i;
    attempt.run(id,learner,placed.id,item.item_id,notebook.id,item.skill_ids,item.activity,'gr-'+id,now.toISOString().slice(0,10),now.toISOString());
    grade.run('gr-'+id,id,i===2?'incorrect':'correct',i===2?0:1,now.toISOString());
  }
  await completeLesson(db,learner,placed.id,true,placed.updated,new Date(now.getTime()+1));
  const statuses=()=>db.sqlite.prepare('SELECT status FROM roadmap_steps WHERE subject_id=? ORDER BY ord').all(notebook.id).map(row=>row.status);
  if (ttsEnabled) {
    assert.deepEqual(statuses(), ['planned','planned','planned','planned','planned'],
      'text evidence cannot place an initial listening step or bypass its prerequisite');
    return;
  }
  assert.deepEqual(statuses(), ['placed','placed','planned','planned','planned']);

  const later=new Date(now.getTime()+2000);
  const request=await createRequest(db,{},learner,learner,parseRequest({
    subjectId:notebook.id,mode:'practice',stepId:steps[0].id,clientRequestId:crypto.randomUUID(),
  }),later);
  const [followup]=await leaseJobs(db,client,{...input,capabilities:['lesson-v3','adaptive-plan','roadmap-v2']},'test',later);
  const next=JSON.parse((await readJob(db,followup.jobId)).context_snapshot);
  assert.equal(next.adaptive.roadmapTask,'extend');
  assert.equal(next.adaptive.step.id,steps[0].id);
  const extension=plan(next,null);
  const skillId=next.adaptive.targetSkills[0];
  extension.subjects[0].roadmapChanges=Array.from({length:3},(_,i)=>({op:'append',step:{
    title:'Tình huống mới '+i,objective:'Vận dụng ở chỗ làm',situation:'Cuộc họp',
    skills:[skillId],band:3,kind:'mixed',
  }}));
  const practice={...structuredClone(fixture),kind:'remediation',estMinutes:15,targetSkills:[skillId],reasonRefs:[skillId]};
  practice.items.forEach((item,i)=>{
    item.skills=[skillId];item.prompt='Tình huống luyện mới '+i+': '+item.prompt;
    if(item.rubric)item.rubric=item.rubric.map(criterion=>({...criterion,skill:skillId}));
  });
  extension.explorations=[{requestId:request.id,subjectId:notebook.id,action:'assign',reason:'Luyện bước đã qua',lesson:practice}];
  const more=await applyResult(db,client,followup.jobId,followup.leaseToken,extension,false,later,undefined,bucket,ttsSubjectIds);
  assert.equal(more.status,200,JSON.stringify(more));
  assert.equal(more.outcome.extraLessonIds.length,1);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM roadmap_steps WHERE subject_id=? AND listening=0').get(notebook.id).n,8);
  assert.equal(db.sqlite.prepare('SELECT status FROM roadmap_steps WHERE id=?').get(steps[0].id).status,'placed');
  for (const valid of [true,false]) {
    const stamp=new Date(later.getTime()+(valid?1000:2000));
    const requested=await createRequest(db,{},learner,learner,parseRequest({
      subjectId:notebook.id,mode:'practice',stepId:steps[0].id,clientRequestId:crypto.randomUUID(),
    }),stamp);
    const [pending]=await leaseJobs(db,client,{...input,capabilities:['lesson-v3','adaptive-plan','roadmap-v2']},'test',stamp);
    const ctx=JSON.parse((await readJob(db,pending.jobId)).context_snapshot);
    assert.equal(ctx.adaptive.roadmapTask,'none');
    const payload=plan(ctx,null);
    const revised=db.sqlite.prepare("SELECT id,title FROM roadmap_steps WHERE subject_id=? AND status='planned' ORDER BY ord LIMIT 1").get(notebook.id);
    payload.subjects[0].roadmapChanges=[{op:'revise',stepId:valid?revised.id:steps[0].id,fields:{title:'Đề xuất sửa bước'}}];
    const lesson=structuredClone(practice);
    lesson.items.forEach(item=>{item.prompt=(valid?'Buổi họp: ':'Nhà ga: ')+item.prompt;});
    payload.explorations=[{requestId:requested.id,subjectId:notebook.id,action:'assign',reason:'Luyện bước đã qua',lesson}];
    const applied=await applyResult(db,client,pending.jobId,pending.leaseToken,payload,false,stamp);
    assert.equal(applied.status,200,JSON.stringify(applied));
    assert.equal(applied.outcome.extraLessonIds.length,1);
    assert.equal(db.sqlite.prepare('SELECT title FROM roadmap_steps WHERE id=?').get(revised.id).title,valid?'Đề xuất sửa bước':revised.title);
    assert.equal(db.sqlite.prepare('SELECT status FROM roadmap_steps WHERE id=?').get(steps[0].id).status,'placed');
    assert.equal((await applyResult(db,client,pending.jobId,pending.leaseToken,payload,false,stamp)).replayed,true);
  }
});

test('daily scheduling and OpenAI dispatch ignore both stored notebook switches', async t => {
  const { redispatchOpenAi } = await import('../build/openai-queue.ts');
  for (const [schedule, openai] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
    await t.test(`ai_enabled=${schedule}, openai_enabled=${openai}`, async t => {
      const db = seed();
      t.after(() => db.sqlite.close());
      db.sqlite.prepare('UPDATE subjects SET ai_enabled=?,legacy_track=NULL WHERE id=?').run(schedule, subject);
      const sent = [];
      const env = { DB: db, OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'fixture', AI_QUEUE: { send: async body => sent.push(body) } };
      await setAiControls(db, env, subject, { ttsEnabled: false }, 'admin');
      db.sqlite.prepare('UPDATE ai_subject_controls SET openai_enabled=? WHERE subject_id=?').run(openai, subject);

      assert.deepEqual(await aiSubjects(db, env), [subject]);
      assert.deepEqual(await aiSubjects(db, env, true), []);
      assert.deepEqual(await queueDaily(db, env, now), { subjects: 1, failed: 0 });
      const jobs = db.sqlite.prepare("SELECT id,status FROM ai_jobs WHERE subject_id=? AND kind='plan' AND purpose='daily'").all(subject);
      assert.deepEqual(jobs.map(job => job.status), ['queued']);
      assert.deepEqual(sent, [{ jobId: jobs[0].id }]);

      const later = new Date(now.getTime() + 180_000);
      sent.length = 0;
      await redispatchOpenAi({ ...env, OPENAI_ENABLED: 'false' }, later);
      assert.deepEqual(sent, []);
      await redispatchOpenAi(env, later);
      assert.deepEqual(sent, [{ jobId: jobs[0].id }]);
      await queueDaily(db, env, later);
      const job = await readJob(db, jobs[0].id);
      assert.equal(job.status, 'queued');
      assert.equal(job.lease_count, 0);
      assert.equal(job.openai_calls, 0);
      assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM ai_jobs WHERE subject_id=? AND purpose='daily'").get(subject).n, 1);
      await maintainJobs(db, new Date(job.expires_at));
      assert.equal((await readJob(db, job.id)).status, 'expired');
    });
  }
});

test('first-lesson recovery retries an unqueued setup, respects budget and redrives deferred jobs only when OpenAI is on', async t => {
  const { consumeOpenAi, redispatchOpenAi } = await import('../build/openai-queue.ts');
  const db = seed();
  t.after(() => db.sqlite.close());
  const current = new Date();
  const earlier = new Date(current.getTime() - 3_600_000);
  const sent = [];
  const env = { DB: db, HUB2_ENABLED: 'true', OPENAI_ENABLED: 'false', OPENAI_API_KEY: 'fixture',
    AI_QUEUE: { send: async body => sent.push(body) } };
  const broken = { ...db, prepare(sql) {
    if (sql.includes('INSERT OR IGNORE INTO ai_jobs')) throw new Error('test: transient write failure');
    return db.prepare(sql);
  } };
  const notebook = await openNotebook(broken, env, learner, learner, parseSubjectInput({title:'Sổ cần phục hồi'}), earlier);
  assert.equal(notebook.status, 'setup');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM ai_jobs').get().n, 0);
  const legacySetup = await createSubject(db, learner, learner, parseSubjectInput({title:'Sổ cũ đang thiết lập'}), earlier);
  const paused = await createSubject(db, learner, learner, parseSubjectInput({title:'Sổ đã tạm dừng'}), earlier);
  await updateSubject(db, learner, paused.id, parseSubjectPatch({revision:0, status:'paused', aiEnabled:true}), earlier);
  await setAiControls(db, env, notebook.id, {ttsEnabled:true}, 'admin');

  await queueDaily(db, env, earlier);
  const jobs = () => db.sqlite.prepare("SELECT id,subject_id,status,trigger FROM ai_jobs WHERE purpose='initial' ORDER BY subject_id").all();
  await recoverInitialPlans(db, { ...env, AI_JOBS_DAILY_CAP:'1' }, earlier);
  assert.deepEqual(jobs(), []);
  const recoveryAt = new Date(earlier.getTime() + 1000);
  await Promise.all([recoverInitialPlans(db, env, recoveryAt), recoverInitialPlans(db, env, recoveryAt)]);
  assert.deepEqual(jobs().map(j => j.subject_id), [notebook.id, legacySetup.id].sort());
  const job = jobs().find(j => j.subject_id === notebook.id);
  let acks = 0;
  const message = { body:{jobId:job.id}, ack:()=>acks++, retry:()=>assert.fail('unexpected retry') };
  await consumeOpenAi({messages:[message]}, env, ()=>'fixture', async ()=>assert.fail('OpenAI is off'));
  assert.equal(acks,1);
  assert.equal((await readJob(db,job.id)).lease_count,0);
  await maintainJobs(db, new Date(current.getTime() - 180_000));
  assert.equal((await readJob(db,job.id)).trigger,'deferred');
  sent.length = 0;
  await redispatchOpenAi(env,current);
  assert.deepEqual(sent,[]);
  const enabled = {...env, OPENAI_ENABLED:'true'};
  await redispatchOpenAi(enabled,current);
  assert(sent.some(body => body.jobId === job.id));
  let modelCalls = 0;
  const unavailable = async () => { modelCalls++; return Response.json({error:{}},{status:503}); };
  await consumeOpenAi({messages:[message,message]}, enabled, ()=>'fixture', unavailable);
  assert.equal(acks,3);
  assert.equal(modelCalls,2);
  const completed = await readJob(db,job.id);
  assert.equal(completed.status,'failed');
  assert.equal(completed.lease_count,1);
  assert.equal(completed.openai_calls,2);
  await recoverInitialPlans(db,env,current);
  assert.equal(jobs().length,2);
});

test('first-lesson recovery leaves a setup notebook with an existing primary untouched', async t => {
  const {db, lesson} = await assigned();
  t.after(() => db.sqlite.close());
  db.sqlite.prepare("UPDATE subjects SET status='setup',legacy_track=NULL WHERE id=?").run(subject);
  await recoverInitialPlans(db, {}, now);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM ai_jobs WHERE purpose='initial'").get().n, 0);
  assert.equal(db.sqlite.prepare("SELECT id FROM learning_lessons WHERE subject_id=? AND slot='primary'").get(subject).id, lesson);
});

test('staging OpenAI dispatch and claim are scoped to the selected notebook and exact queued job', async () => {
  const db = seed();
  const sent = [];
  const bindings = { OPENAI_ENABLED:'true', ENVIRONMENT: 'staging', OPENAI_SUBJECT_IDS: subject, AI_QUEUE: { send: async body => sent.push(body) } };
  const scheduled = await enqueue(db, bindings, { learnerId: learner, subjectId: subject, kind: 'plan', purpose: 'daily' }, now);
  const other = await enqueue(db, {}, { learnerId: learner, kind: 'plan', purpose: 'daily' }, now);
  assert.deepEqual(sent, [{ jobId: scheduled.id }]);
  const enabled = await aiSubjects(db, bindings);
  assert.deepEqual(enabled, [subject]);
  assert.deepEqual(await leaseJobs(db, client, { ...input, jobId: scheduled.id, excludeSubjectIds: enabled }, 'staging', now), []);
  const [legacy] = await leaseJobs(db, client, { ...input, excludeSubjectIds: enabled }, 'staging', now);
  assert.equal(legacy.jobId, other.id);
  const [selected] = await leaseJobs(db, client, { ...input, jobId: scheduled.id, subjectIds: [subject], capabilities: ['lesson-v3', 'adaptive-plan'] }, 'staging', now);
  assert.equal(selected.jobId, scheduled.id);
  assert.deepEqual(await leaseJobs(db, client, { ...input, jobId: scheduled.id, subjectIds: [subject] }, 'staging', now), []);
});

test('Queue sends a child photo as private image data and stops for deleted photos or when OpenAI is globally off', async t => {
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  for (const mode of ['child', 'deleted', 'global-off', 'limit']) {
    const {db, lesson} = await assigned();
    t.after(() => db.sqlite.close());
    db.sqlite.prepare("UPDATE learner_settings SET role='child',display_name='Học thử' WHERE user_id=?").run(learner);
    const photo='img_aaaaaaaaaaaaaaaaaaaa';
    db.sqlite.prepare(`INSERT INTO attachments(id,learner_id,r2_key,mime,bytes,width,height,sha256,created_at,expires_at,deleted_at)
      VALUES(?,?,'private-key','image/png',4,2,2,?,'2026-10-01','2099-01-01',?)`).run(photo,learner,'0'.repeat(64),null);
    db.sqlite.prepare("UPDATE lesson_items SET payload=json_set(payload,'$.attachment','optional') WHERE lesson_id=? AND item_id='i3'").run(lesson);
    await saveDraft(db,learner,lesson,{revision:0,answers:{i3:{answer:'',attachmentIds:[photo]}}},now);
    const sub=await submitLesson(db,learner,lesson,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:'guided',itemIds:['i3']},now);
    if (mode==='deleted') db.sqlite.prepare("UPDATE attachments SET deleted_at='2026-11-01' WHERE id=?").run(photo);
    const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'fake',AI_QUEUE:{send:async()=>{}},UPLOADS:{get:async()=>({size:4,arrayBuffer:async()=>new Uint8Array([1,2,3,4]).buffer})}};
    await setAiControls(db,env,subject,{ttsEnabled:true},'admin');
    if (mode === 'global-off') env.OPENAI_ENABLED = 'false';
    const job=await queueSubmission(db,env,learner,sub.id,new Date());
    let calls=0,acks=0,captured;
    const batch={messages:[{body:{jobId:job.id},ack:()=>acks++,retry:()=>assert.fail('unexpected retry')}]};
    await consumeOpenAi(batch,env,()=> 'fixture',async (_url,request)=>{
      calls++;
      captured=JSON.parse(request.body);
      if (mode==='limit') return Response.json({error:{}},{status:503});
      const context=JSON.parse(captured.input[0].content[0].text.split('\n')[2]);
      const a=context.attempts[0];
      const result={contract:'assess-result/1',contextHash:context.contextHash,summary:'Chấm bài thử',grades:[{attemptId:a.attemptId,result:'incorrect',score:0,rubricScores:a.rubric.map(r=>({criterion:r.criterion,points:0,max:r.points})),feedback:'Xem lại cách chia động từ.',correction:'',errors:[{skillId:a.skills[0],label:'Lỗi thử',category:'application',evidence:'Paul mögen'}],checkItem:null}],diagnosis:[],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null,usage:{model:'fake',inputTokens:0,outputTokens:0,ms:0}};
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
    });
    if (captured) {
      const body=captured, content=body.input[0].content;
      assert.equal(body.model,'gpt-6.2-sol');
      assert.equal(body.reasoning.effort,'medium');
      assert.equal(content[1].image_url,'data:image/png;base64,AQIDBA==');
      assert(!JSON.stringify(body).includes(learner));
      assert(!JSON.stringify(body).includes('Test adult'));
      assert(!JSON.stringify(body).includes('Học thử'));
      assert(!JSON.stringify(body).includes('/api/automation'));
      assert.match(content[0].text,/Người học/);
    }
    assert.equal(acks,1);
    assert.equal(calls,mode==='child' || mode==='limit' ? 1 : 0);
    if(mode==='limit') assert.equal(db.sqlite.prepare('SELECT openai_calls FROM ai_jobs WHERE id=?').get(job.id).openai_calls,1);
    const saved=await readJob(db,job.id);
    if(mode==='child') {
      assert.equal(saved.status,'succeeded',saved.error);
      assert.equal(saved.cost_usd, 70 / 1e6);
      db.sqlite.prepare("INSERT INTO guardians VALUES('guardian',?,'admin','2026-11-18')").run(learner);
      const {canAccessLearner}=await import('../lib/access.ts');
      assert.equal(await canAccessLearner(db,{id:'guardian'},learner,'read_work'),true);
      const [feedback]=await readLessonSubmissions(db,learner,lesson);
      assert.match(feedback.attempts[0].feedback,/chưa đối chiếu được với bài viết tay/);
      const grade=db.sqlite.prepare('SELECT errors FROM grades WHERE id=?').get(JSON.parse(saved.outcome).gradeIds[0]);
      assert.equal(JSON.parse(grade.errors)[0].unverified,true);
    }
    if(mode==='deleted') { assert.equal(saved.status,'failed'); assert.match(saved.error,/xoá|hết hạn/); }
    if(mode==='global-off') { assert.equal(saved.status,'queued'); assert.equal(saved.openai_calls,0); }
  }
});

test('Queue grades short off-topic answers and blank attempts without fabricated evidence', async t => {
 const {consumeOpenAi}=await import('../build/openai-queue.ts');
 for(const answer of ['ok lah','','I like turtles']) {
  const {db,lesson}=await assigned();t.after(()=>db.sqlite.close());
  await saveDraft(db,learner,lesson,{revision:0,answers:{i3:{answer:'placeholder'}}},now);
  const sub=await submitLesson(db,learner,lesson,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:'guided',itemIds:['i3']},now);
  db.sqlite.prepare('UPDATE attempts SET answer=? WHERE submission_id=?').run(answer,sub.id);
  const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'fake',AI_QUEUE:{send:async()=>{}}};
  const job=await queueSubmission(db,env,learner,sub.id,new Date());let calls=0;
  await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>assert.fail('unexpected retry')}]},env,()=> 'prompt',async(_url,request)=>{
   calls++; const body=JSON.parse(request.body),ctx=JSON.parse((typeof body.input==='string'?body.input:body.input[0].content[0].text).split('\n')[2]),a=ctx.attempts[0],blank=!answer;
   const result={contract:'assess-result/1',contextHash:ctx.contextHash,summary:'',grades:[{attemptId:a.attemptId,result:blank?'ungradable':'incorrect',score:0,
    rubricScores:blank?[]:a.rubric.map(r=>({criterion:r.criterion,points:0,max:r.points})),feedback:'Hãy trả lời theo yêu cầu.',correction:'',errors:[],checkItem:null}],
    diagnosis:[],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null};
   return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
  });
  const saved=await readJob(db,job.id);assert.equal(saved.status,'succeeded',saved.error);assert.equal(calls,1);
  const grade=db.sqlite.prepare('SELECT result,score,errors FROM grades WHERE job_id=?').get(job.id);
  assert.equal(grade.result,answer?'incorrect':'ungradable');assert.equal(grade.score,0);assert.deepEqual(JSON.parse(grade.errors),[]);
 }
});

test('Queue retains safe validation diagnostic after one invalid assessment response without rebilling on redelivery', async t => {
 const {consumeOpenAi}=await import('../build/openai-queue.ts');
 const {db,lesson}=await assigned();t.after(()=>db.sqlite.close());
 await saveDraft(db,learner,lesson,{revision:0,answers:{i3:{answer:'ok lah'}}},now);
 const sub=await submitLesson(db,learner,lesson,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:'guided',itemIds:['i3']},now);
 const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'fake',AI_QUEUE:{send:async()=>{}}};
 const job=await queueSubmission(db,env,learner,sub.id,new Date());let calls=0;
 await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>assert.fail('unexpected retry')}]},env,()=> 'prompt',async(_url,request)=>{
  calls++;const body=JSON.parse(request.body),ctx=JSON.parse((typeof body.input==='string'?body.input:body.input[0].content[0].text).split('\n')[2]),a=ctx.attempts[0];
  const result={contract:'assess-result/1',summary:'',grades:[{attemptId:a.attemptId,result:'incorrect',score:0,rubricScores:'invalid',feedback:'private response',correction:'',errors:[],checkItem:null}],diagnosis:[],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null};
  return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
 });
 await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>assert.fail()}]},env,()=> 'prompt',async()=>assert.fail('duplicate paid call'));
 const saved=await readJob(db,job.id);assert.equal(saved.status,'failed');assert.equal(calls,1);
 assert.equal(saved.openai_calls,1);
 assert.match(saved.error,/^contract_error:invalid_type \/grades\/0\/rubricScores$/);assert.doesNotMatch(saved.error,/private response|ok lah/);
});

test('Queue matches normalized rubric names on first validation and saves original criteria', async t => {
 const {consumeOpenAi}=await import('../build/openai-queue.ts');
 for (const kind of ['normalized','positional','duplicate','missing','wrong_max']) {
  const {db,lesson}=await assigned();t.after(()=>db.sqlite.close());
  await saveDraft(db,learner,lesson,{revision:0,answers:{i3:{answer:'ok lah'}}},now);
  const sub=await submitLesson(db,learner,lesson,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:'guided',itemIds:['i3']},now);
  const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'fake',AI_QUEUE:{send:async()=>{}}};
  const job=await queueSubmission(db,env,learner,sub.id,new Date());let calls=0;const logs=[];
  const original=console.info;console.info=(...args)=>logs.push(args.join(' '));
  try {
   await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>assert.fail('unexpected retry')}]},env,()=> 'prompt',async(_url,request)=>{
    calls++;const body=JSON.parse(request.body),ctx=JSON.parse((typeof body.input==='string'?body.input:body.input[0].content[0].text).split('\n')[2]),a=ctx.attempts[0];
    const scores=a.rubric.map((r,i)=>({criterion:kind==='positional'?'Different '+i:'  '+r.criterion.toUpperCase()+'  .  ',points:0,max:r.points}));
    if(kind==='normalized')scores.reverse();
    if(kind==='duplicate')scores[1].criterion=scores[0].criterion;
    if(kind==='missing')scores.pop();if(kind==='wrong_max')scores[0].max+=1;
    const result={contract:'assess-result/1',summary:'',grades:[{attemptId:a.attemptId,result:'incorrect',score:0,rubricScores:scores,feedback:'Hãy trả lời theo yêu cầu.',correction:'',errors:[],checkItem:null}],diagnosis:[],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null};
    return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
   });
  } finally {console.info=original;}
  const saved=await readJob(db,job.id), valid=['normalized','wrong_max'].includes(kind);
  assert.equal(saved.status,valid?'succeeded':'failed',saved.error);assert.equal(calls,1);
  assert.ok(logs.some(line=>line.includes('assess_first_validation') && line.includes(`"passed":${valid}`)));
  if(valid){const grade=db.sqlite.prepare('SELECT rubric_scores FROM grades WHERE job_id=?').get(job.id);
   const item=JSON.parse(db.sqlite.prepare("SELECT payload FROM lesson_items WHERE lesson_id=? AND item_id='i3'").get(lesson).payload);
   const names=item.rubric.map(x=>x.criterion);
   assert.deepEqual(JSON.parse(grade.rubric_scores).map(x=>x.criterion),kind==='normalized'?names.reverse():names);}
  else assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM grades WHERE job_id=?').get(job.id).n,0);
 }
});

test('stored ambiguous v2 rubric remains readable and ends new assessments before calling a grader', async t => {
  const { db, lesson } = await assigned();
  t.after(() => db.sqlite.close());
  const { knowledge, gradingMode, ...pack } = JSON.parse(db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE id=?').get(lesson).payload);
  void knowledge;
  void gradingMode;
  pack.contract = 'lesson-package/2';
  assert.deepEqual(validateLessonPackage(pack).issues, []);
  const rubric = pack.items.find(item => item.id === 'i3').rubric;
  rubric[1].criterion = '  ' + rubric[0].criterion.toUpperCase() + ' .';
  assert.ok(validateLessonPackage(pack).issues.some(issue => issue.code === 'rubric_identity'));
  const id = await insertLessonV2(db, { learnerId: learner, subjectId: subject, day: '2026-10-12', lesson: pack, now });
  const submit = (itemId, answer, revision, time) => submitLesson(db, learner, id, {
    clientSubmissionId: crypto.randomUUID(), stage: null, itemIds: [itemId],
    draftRevision: revision, answers: { [itemId]: { answer } },
  }, time);
  const prior = await submit('i5', 'Am Samstag möchte ich lernen.', 0, now);
  const priorJob = await queueSubmission(db, {}, learner, prior.id, now);
  const pick = { ...input, kinds: ['assess'], capabilities: [] };
  const [legacyLease] = await leaseJobs(db, client, { ...pick, jobId: priorJob.id }, 'test', now);
  const context = JSON.parse((await readJob(db, priorJob.id)).context_snapshot);
  const [attempt] = context.attempts;
  const feedback = 'Bài làm thử đã được chấm.';
  const result = {
    contract: 'assess-result/1', contextHash: context.contextHash, summary: '',
    grades: [{ attemptId: attempt.attemptId, result: 'correct', score: 1, feedback, correction: '', errors: [], checkItem: null,
      rubricScores: attempt.rubric.map(r => ({ criterion: r.criterion, points: r.points, max: r.points })).reverse() }],
    diagnosis: [], masteryProposals: [], errorPatternUpdates: [], reviewProposals: [], recheckDecision: null,
    usage: { model: 'fake', inputTokens: 0, outputTokens: 0, ms: 0 },
  };
  assert.equal((await applyResult(db, client, priorJob.id, legacyLease.leaseToken, result, false, now)).status, 200);
  const pending = await submit('i3', 'Paul möchte heute arbeiten.', 1, new Date(now.getTime() + 1000));
  const snapshot = () => ({
    pack: db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE id=?').get(id),
    items: db.sqlite.prepare('SELECT payload FROM lesson_items WHERE lesson_id=? ORDER BY item_id').all(id),
    attempts: db.sqlite.prepare('SELECT * FROM attempts WHERE lesson_id=? ORDER BY id').all(id),
    grades: db.sqlite.prepare('SELECT * FROM grades WHERE attempt_id IN (SELECT id FROM attempts WHERE lesson_id=?)').all(id),
  });
  const before = snapshot();
  const job = await queueSubmission(db, {}, learner, pending.id, now);
  const pickAmbiguous = { ...pick, jobId: job.id };
  assert.deepEqual(await leaseJobs(db, client, pickAmbiguous, 'test', now), []);
  const failed = await readJob(db, job.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /tiêu chí/);
  assert.equal(failed.lease_count, 1);
  const replay = await queueSubmission(db, {}, learner, pending.id, now);
  assert.equal(replay.id, job.id);
  assert.equal(replay.status, 'failed');
  assert.deepEqual(await leaseJobs(db, client, pickAmbiguous, 'test', now), []);
  assert.equal((await readLessonV2(db, learner, id)).items.length, pack.items.length);
  const history = await readLessonSubmissions(db, learner, id);
  assert.equal(history[0].job_status, 'failed');
  assert.equal(history[1].attempts[0].feedback, feedback);
  assert.equal((await lessonSummary(db, learner, id, now)).pending, 0);
  assert.deepEqual(snapshot(), before);
});

test('Queue saves score and result derived from rubric even when model disagrees', async t => {
 const {consumeOpenAi}=await import('../build/openai-queue.ts');
 const {db,lesson}=await assigned();t.after(()=>db.sqlite.close());
 await saveDraft(db,learner,lesson,{revision:0,answers:{i3:{answer:'ok lah'}}},now);
 const sub=await submitLesson(db,learner,lesson,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:'guided',itemIds:['i3']},now);
 const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'fake',AI_QUEUE:{send:async()=>{}}};
 const job=await queueSubmission(db,env,learner,sub.id,new Date());let calls=0;
 await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>assert.fail()}]},env,()=> 'prompt',async(_url,request)=>{
  calls++;const body=JSON.parse(request.body),ctx=JSON.parse((typeof body.input==='string'?body.input:body.input[0].content[0].text).split('\n')[2]),a=ctx.attempts[0];
  const result={contract:'assess-result/1',summary:'',grades:[{attemptId:a.attemptId,result:'correct',score:1,rubricScores:a.rubric.map(r=>({criterion:r.criterion,points:0,max:r.points})),feedback:'Hãy thử lại.',correction:'',errors:[],checkItem:null}],diagnosis:[],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null};
  return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
 });
 const saved=await readJob(db,job.id);assert.equal(saved.status,'succeeded',saved.error);assert.equal(calls,1);
 const grade=db.sqlite.prepare('SELECT result,score FROM grades WHERE job_id=?').get(job.id);assert.equal(grade.result,'incorrect');assert.equal(grade.score,0);
});


async function submitWhole(db, lessonId, at) {
  return submitLesson(db, learner, lessonId, {
    clientSubmissionId: crypto.randomUUID(), draftRevision: 0, stage: null, itemIds: null,
    answers: { i1: { answer: '["a"]' } },
  }, at);
}

test('W4 applies one 45-minute primary per notebook at midnight with open extras', async t => {
  const db = seed();
  t.after(() => db.sqlite.close());
  db.sqlite.exec("UPDATE learner_settings SET daily_target_minutes=45; UPDATE subjects SET legacy_track=NULL");
  const notebooks = [subject];
  for (const title of ['Rust', 'Tiếng Việt']) {
    const notebook = await createSubject(db, learner, learner, parseSubjectInput({ title }), now);
    notebooks.push(notebook.id);
  }
  const activate = db.sqlite.prepare("UPDATE subjects SET status='active',ai_enabled=1,roadmap=? WHERE id=?");
  const insertSkill = db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,description,path_order,prerequisites,status,origin,created_at,updated_at)
    VALUES(?,?,?,'modalverb-infinitiv','Skill','',1,'[]','active','ai','t','t')`);
  const insertExtra = db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,slot,est_minutes)
    VALUES(?,?,?,?,'2026-11-18','t','3','extra',15)`);
  for (const [index, id] of notebooks.entries()) {
    const skill = 'sk_' + String(index).padStart(20, '0');
    insertSkill.run(skill, id, learner);
    activate.run(JSON.stringify([{ title:'Bước tiếp theo', objective:'Luyện câu', situation:'Lịch họp', skills:[skill], mode:'new' }]), id);
    insertExtra.run('extra-' + index, learner, id, JSON.stringify(fixture));
  }
  const extras = () => db.sqlite.prepare("SELECT id,draft,payload,completed_at FROM learning_lessons WHERE slot='extra' ORDER BY id").all();
  const previousExtras = extras();
  const midnight = new Date('2026-11-18T23:00:00Z');
  assert.deepEqual(await queueDaily(db, {}, midnight), { subjects: 3, failed: 0 });
  for (let i = 0; i < 3; i++) {
    const [lease] = await leaseJobs(db, client, {...input,capabilities:['lesson-v3','adaptive-plan']}, 'test', midnight);
    const context = JSON.parse((await readJob(db, lease.jobId)).context_snapshot);
    assert.equal(context.adaptive.minutes, 45);
    const lesson = {...structuredClone(fixture), gradingMode:'whole-lesson', estMinutes:45};
    const short = fixture.items.find(item => item.input === 'short' && item.rubric);
    const long = fixture.items.find(item => item.input === 'long');
    const extended = context.subjects[0].framework.key === 'rust-core'
      ? {...long, input:'code', language:'rust', starter:'fn main() {}', lines:6}
      : long;
    lesson.items = Array.from({length:18}, (_, index) => {
      const sample = index < 3 ? extended : short;
      return {...sample, id:'i' + (index + 1), prompt:sample.prompt + ' Tình huống ' + (index + 1),
        estMinutes: index < 3 ? 5 : 2};
    });
    lesson.stages = [{stage:'independent',itemIds:lesson.items.map(item => item.id)}];
    const result = plan(context, lesson);
    result.subjects[0].skillChanges = [];
    const applied = await applyResult(db, client, lease.jobId, lease.leaseToken, result, false, midnight);
    assert.equal(applied.status, 200, JSON.stringify(applied));
    assert.equal(applied.outcome.subjects[0].lessonIds.length, 1);
  }
  assert.deepEqual(await queueDaily(db, {}, midnight), { subjects: 0, failed: 0 });
  const saved = db.sqlite.prepare("SELECT subject_id,est_minutes,assigned_date FROM learning_lessons WHERE slot='primary' ORDER BY subject_id").all();
  assert.deepEqual(saved.map(row => ({...row})), notebooks.sort().map(id => ({ subject_id:id, est_minutes:45, assigned_date:'2026-11-19' })));
  assert.deepEqual(extras(), previousExtras);
});

test('W4 blocks completion-only and partial submissions; a late whole submission prepares the following day', async t => {
  const { db, lesson } = await assigned();
  t.after(() => db.sqlite.close());
  db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL WHERE id=?').run(subject);
  db.sqlite.prepare("UPDATE learning_lessons SET assigned_date='2026-11-18' WHERE id=?").run(lesson);
  const before = new Date('2026-11-18T22:59:00Z');
  // An older reader can submit selected items without a stage. This does not count as Nộp bài.
  await submitLesson(db, learner, lesson, {
    clientSubmissionId:crypto.randomUUID(),draftRevision:0,stage:null,itemIds:['i1'],
    answers:{ i1:{answer:'["a"]'} },
  }, before);
  const midnight = new Date('2026-11-18T23:00:00Z');
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=? WHERE id=?').run(before.toISOString(),lesson);
  assert.deepEqual(await queueDaily(db, {}, midnight), { subjects:0, failed:0 });
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=NULL WHERE id=?').run(lesson);

  const late = new Date('2026-11-18T23:00:01Z');
  const submission = await submitLesson(db, learner, lesson, {
    clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:null,itemIds:null,
    answers:{ i1:{answer:'["a"]'}, i3:{answer:'Ich kann am Montag nicht kommen.'} },
  }, late);
  assert.equal(submission.stage, null);
  assert.deepEqual(await queueDaily(db, {}, late), { subjects:0, failed:0 });
  const prepared = await queuePreparedDaily(db, {}, learner, lesson, late);
  assert.equal((await readJob(db, prepared.id)).learning_day, '2026-11-20');
  assert.equal((await queuePreparedDaily(db, {}, learner, lesson, late)).id, prepared.id);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n, 1);
});

test('F4b stores a validated plan without learning writes and cron discards a stale revision', async () => {
  const {db, lesson} = await assigned();
  db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL WHERE id=?').run(subject);
  const before = new Date('2026-10-24T21:59:00Z');
  await submitWhole(db, lesson, before);
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=?,updated=? WHERE id=?').run(before.toISOString(),before.toISOString(),lesson);
  const q = await queuePreparedDaily(db, {}, learner, lesson, before);
  assert.equal((await readJob(db,q.id)).learning_day,'2026-10-25');
  const [lease] = await leaseJobs(db, client, {...input,capabilities:['lesson-v3','adaptive-plan']}, 'test', before);
  const context=JSON.parse((await readJob(db,q.id)).context_snapshot);
  const leasedSnapshot=await readJob(db,q.id);
  const result=plan(context,null);
  const r=await applyResult(db,client,q.id,lease.leaseToken,result,false,before);
  assert.equal(r.status,200,JSON.stringify(r));
  assert.equal(r.outcome.prepared,true);
  assert.equal((await readJob(db,q.id)).status,'prepared');
  await assert.rejects(failLeasedJob(db,leasedSnapshot,true,before),{status:409});
  assert.equal((await readJob(db,q.id)).status,'prepared');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,1);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans').get().n,1);
  const originalBatch=db.batch.bind(db);
  let changedDuringApply=false;
  db.batch=async statements=>{
    if (!changedDuringApply && statements.some(statement=>statement.sql.includes('UPDATE ai_jobs SET apply_token='))) {
      changedDuringApply=true;
      db.sqlite.prepare('UPDATE subjects SET revision=revision+1 WHERE id=?').run(subject);
    }
    return originalBatch(statements);
  };
  const midnight=new Date('2026-10-24T22:00:00Z');
  await applyPreparedDaily(db,midnight);
  assert.equal(changedDuringApply,true);
  assert.equal((await readJob(db,q.id)).status,'failed');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans WHERE job_id=?').get(q.id).n,0);
  await queueDaily(db,{},midnight); await queueDaily(db,{},midnight);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND purpose='daily' AND learning_day='2026-10-25'").get(subject).n,2);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,1);
  db.sqlite.close();
});

test('invalid prepared result with prior failures reaches a replayable terminal state', async t => {
  const {db,lesson}=await assigned(); t.after(()=>db.sqlite.close());
  db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL WHERE id=?').run(subject);
  const before=new Date('2026-10-24T21:59:00Z');
  await submitWhole(db,lesson,before);
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=?,updated=? WHERE id=?').run(before.toISOString(),before.toISOString(),lesson);
  const q=await queuePreparedDaily(db,{},learner,lesson,before);
  const [lease]=await leaseJobs(db,client,{...input,capabilities:['lesson-v3','adaptive-plan']},'test',before);
  const context=JSON.parse((await readJob(db,q.id)).context_snapshot);
  await applyResult(db,client,q.id,lease.leaseToken,plan(context,null),false,before);
  const invalid={}, hash=await sha256Hex(canonical(invalid));
  db.sqlite.prepare('UPDATE prepared_daily_plans SET result=?,result_hash=? WHERE job_id=?').run(JSON.stringify(invalid),hash,q.id);
  db.sqlite.prepare('UPDATE ai_jobs SET validation_failures=2 WHERE id=?').run(q.id);
  const midnight=new Date('2026-10-24T22:00:00Z');
  await applyPreparedDaily(db,midnight);
  const saved=await readJob(db,q.id);
  assert.equal(saved.status,'failed'); assert.equal(saved.result_hash,hash);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans WHERE job_id=?').get(q.id).n,0);
  assert.equal((await applyResult(db,client,q.id,lease.leaseToken,invalid,false,midnight)).replayed,true);
  db.sqlite.prepare("INSERT INTO subjects(id,learner_id,title,template,status,ai_enabled,created_by,created_at,updated_at) VALUES('sub_cccccccccccccccccccc',?,'Other','skill','active',1,?,'t','t')").run(learner,learner);
  const prepare=db.prepare.bind(db);let failOnce=true;
  db.prepare=sql=>{
    if(failOnce && sql.includes('SELECT s.id,s.learner_id,j.id AS prior_id')) {failOnce=false;throw new Error('fixture queue unavailable');}
    return prepare(sql);
  };
  await assert.rejects(recoverFailedPreparedDaily(db,{},midnight),/fixture queue unavailable/);
  await recoverFailedPreparedDaily(db,{},new Date(midnight.getTime()+5*60000));
  await recoverFailedPreparedDaily(db,{},new Date(midnight.getTime()+10*60000));
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND dedupe_key LIKE '%:r1'").get(subject).n,1);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE subject_id='sub_cccccccccccccccccccc'").get().n,0);
});

test('identical submissions straddling midnight replay the saved outcome',async t=>{
  const {db,lesson}=await assigned();t.after(()=>db.sqlite.close());
  const skill=db.sqlite.prepare('SELECT id FROM skills WHERE subject_id=?').get(subject).id;
  db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL,roadmap=? WHERE id=?').run(JSON.stringify([{title:'Luyện tiếp',objective:'Viết câu',situation:'Công việc',skills:[skill],mode:'new'}]),subject);
  const before=new Date('2026-10-13T21:59:00Z'), midnight=new Date('2026-10-13T22:00:00Z');
  await submitWhole(db,lesson,before);
  const q=await queuePreparedDaily(db,{},learner,lesson,before);
  const [lease]=await leaseJobs(db,client,{...input,capabilities:['lesson-v3','adaptive-plan']},'test',before);
  const context=JSON.parse((await readJob(db,q.id)).context_snapshot);
  const next=structuredClone(fixture);next.estMinutes=45;next.kind=context.adaptive.mode==='learn'?'new':'remediation';
  next.items.forEach((item,i)=>item.prompt+=' Tình huống mới '+i);
  const result=plan(context,next);result.subjects[0].skillChanges=[];
  const prepare=db.prepare.bind(db);let release,reached,intercepted=false;
  const waiting=new Promise(resolve=>{reached=resolve;});const resume=new Promise(resolve=>{release=resolve;});
  db.prepare=sql=>{
    const statement=prepare(sql);
    if(!intercepted && sql.startsWith('SELECT revision,status,system_kind,framework,legacy_track') && sql.includes('FROM subjects WHERE id=? AND learner_id=?')) {
      intercepted=true;const first=statement.first.bind(statement);
      statement.first=async()=>{reached();await resume;return first();};
    }
    return statement;
  };
  const earlier=applyResult(db,client,q.id,lease.leaseToken,result,false,before);
  await waiting;
  const later=await applyResult(db,client,q.id,lease.leaseToken,result,false,midnight);
  release();const replay=await earlier;
  assert.equal(later.replayed,false);assert.equal(replay.replayed,true);
  assert.deepEqual(replay.outcome,later.outcome);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(q.id).n,1);
});

test('F4b queues tomorrow across Berlin DST and respects independent notebooks', async () => {
  const {db,lesson}=await assigned();
  db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL WHERE id=?').run(subject);
  const before=new Date('2026-03-28T22:59:00Z');
  db.sqlite.prepare("UPDATE learning_lessons SET assigned_date='2026-03-28' WHERE id=?").run(lesson);
  await submitWhole(db, lesson, before);
  const first=await queuePreparedDaily(db,{},learner,lesson,before);
  assert.equal((await readJob(db,first.id)).learning_day,'2026-03-29');
  assert.equal((await readJob(db,first.id)).expires_at,'2026-03-29T22:00:00.000Z');
  const second=await createSubject(db,learner,learner,parseSubjectInput({title:'Second'}),before);
  db.sqlite.prepare("UPDATE subjects SET status='active',ai_enabled=1 WHERE id=?").run(second.id);
  db.sqlite.prepare("INSERT INTO learning_lessons(id,user_id,subject_id,track,payload,assigned_date,updated,package_version,slot,completed_at) SELECT 'les_bbbbbbbbbbbbbbbbbbbb',user_id,?,NULL,payload,'2026-03-29',updated,package_version,'primary',? FROM learning_lessons WHERE id=?").run(second.id,'2026-03-28T23:01:00.000Z',lesson);
  const after=new Date('2026-03-28T23:01:00Z');
  db.sqlite.prepare("INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at) VALUES('dst-submission',?,'les_bbbbbbbbbbbbbbbbbbbb','whole-lesson','dst','hash','graded',?)").run(learner,after.toISOString());
  const q=await queuePreparedDaily(db,{},learner,'les_bbbbbbbbbbbbbbbbbbbb',after);
  assert.equal((await readJob(db,q.id)).learning_day,'2026-03-30');
  db.sqlite.close();
});


test('F4b undoes completion before midnight and discards expired prepared jobs', async () => {
  for (const expired of [false,true]) {
    const {db,lesson}=await assigned();
    db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL WHERE id=?').run(subject);
    const at=new Date('2026-10-13T21:30:00Z');
    await submitWhole(db, lesson, at);
    db.sqlite.prepare("UPDATE learning_lessons SET completed_at=?,updated=? WHERE id=?").run(at.toISOString(),at.toISOString(),lesson);
    const q=await queuePreparedDaily(db,{},learner,lesson,at);
    const [lease]=await leaseJobs(db,client,{...input,capabilities:['lesson-v3','adaptive-plan']},'test',at);
    const context=JSON.parse((await readJob(db,q.id)).context_snapshot);
    const result=await applyResult(db,client,q.id,lease.leaseToken,plan(context,null),false,at);
    assert.equal(result.outcome.prepared,true);
    if (!expired) await completeLesson(db,learner,lesson,false,at.toISOString(),new Date('2026-10-13T21:35:00Z'));
    await applyPreparedDaily(db,new Date(expired?'2026-10-14T22:00:00Z':'2026-10-13T22:00:00Z'));
    const job=await readJob(db,q.id);
    assert.equal(job.status,expired?'expired':'cancelled');
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans').get().n,0);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,1);
    db.sqlite.close();
  }
});


for (const change of ['none','undo','revision','temporary-error']) test('F4b primary at midnight: '+change, async () => {
  const {db,lesson}=await assigned();
  const skill=db.sqlite.prepare('SELECT id FROM skills WHERE subject_id=?').get(subject).id;
  db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL,roadmap=? WHERE id=?').run(JSON.stringify([{title:'Luyện tiếp',objective:'Viết câu',situation:'Công việc',skills:[skill],mode:'new'}]),subject);
  const at=new Date('2026-10-13T21:59:00Z');
  await submitWhole(db, lesson, at);
  if(change==='undo') db.sqlite.prepare('UPDATE learning_lessons SET completed_at=?,updated=? WHERE id=?').run(at.toISOString(),at.toISOString(),lesson);
  const q=await queuePreparedDaily(db,{},learner,lesson,at);
  const [lease]=await leaseJobs(db,client,{...input,capabilities:['lesson-v3','adaptive-plan']},'test',at);
  const context=JSON.parse((await readJob(db,q.id)).context_snapshot);
  const next=structuredClone(fixture);next.estMinutes=45;next.kind=context.adaptive.mode==='learn'?'new':'remediation';
  next.items.forEach((item,i)=>item.prompt += ' Tình huống mới '+i);
  const result=plan(context,next);result.subjects[0].skillChanges=[];
  const r=await applyResult(db,client,q.id,lease.leaseToken,result,false,at);
  assert.equal(r.status,200,JSON.stringify(r));
  assert.equal(r.outcome.prepared,true);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,1);
  if(change==='undo') await completeLesson(db,learner,lesson,false,at.toISOString(),new Date('2026-10-13T21:59:30Z'));
  if(change==='revision') db.sqlite.prepare('UPDATE subjects SET revision=revision+1 WHERE id=?').run(subject);
  const midnight=new Date('2026-10-13T22:00:00Z');
  if(change==='temporary-error') {
    await beginDailyCron(db,{},midnight);
    const batch=db.batch.bind(db);let failed=false;
    db.batch=async statements=>{
      if(!failed && statements.some(s=>s.sql.includes('UPDATE ai_jobs SET apply_token='))) {failed=true;throw new Error('fixture transient');}
      return batch(statements);
    };
    assert.equal((await applyPreparedDaily(db,midnight)).failed,1);
    await finishDailyCron(db,midnight,true);
    assert.equal((await readJob(db,q.id)).status,'prepared');
  } else await applyPreparedDaily(db,midnight);
  await applyPreparedDaily(db,new Date(midnight.getTime()+5*60000));
  if(change==='temporary-error') {
    await reconcileDailyCron(db,new Date(midnight.getTime()+5*60000));
    const journal=db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs').get();
    assert.equal(journal.status,'verified');
    assert.equal(JSON.parse(journal.outcome).hadPhaseFailure,true);
    const alerts=await collectAlerts(db,{},new Date('2026-10-14T04:00:00Z'));
    assert(!alerts.some(a=>a.code==='nightly-check-missing'||a.code==='nightly-plan-missing'));
  }
  assert.equal((await readJob(db,q.id)).status,change==='revision'?'failed':'succeeded');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(q.id).n,change==='revision'?0:1);
  assert.equal(db.sqlite.prepare('SELECT completed_at FROM learning_lessons WHERE id=?').get(lesson).completed_at,null);
  assert.equal(db.sqlite.prepare('SELECT answer FROM attempts WHERE lesson_id=?').get(lesson).answer,'["a"]');
  await queueDaily(db,{},midnight);await queueDaily(db,{},midnight);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND purpose='daily' AND learning_day='2026-10-14'").get(subject).n,change==='revision'?2:1);
  db.sqlite.close();
});

test('Queue cleans auxiliary assess fields before validation and saves rubric-derived grade',async t=>{
 const {consumeOpenAi}=await import('../build/openai-queue.ts');
 const {db,lesson}=await assigned();t.after(()=>db.sqlite.close());
 await saveDraft(db,learner,lesson,{revision:0,answers:{i3:{answer:'ok lah'}}},now);
 const sub=await submitLesson(db,learner,lesson,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:'guided',itemIds:['i3']},now);
 const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'fake',AI_QUEUE:{send:async()=>{}}},job=await queueSubmission(db,env,learner,sub.id,new Date());
 let calls=0;const logs=[],old=console.info;console.info=(...args)=>logs.push(args.join(' '));
 try {await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>assert.fail()}]},env,()=> 'prompt',async(_url,request)=>{
  calls++;const body=JSON.parse(request.body),ctx=JSON.parse((typeof body.input==='string'?body.input:body.input[0].content[0].text).split('\n')[2]),a=ctx.attempts[0];
  const result={contract:'assess-result/1',summary:'',grades:[{attemptId:a.attemptId,result:'correct',score:1,rubricScores:a.rubric.map(r=>({criterion:r.criterion,points:0,max:0})),feedback:'Thử lại.',correction:'',errors:[],checkItem:{id:'wrong id'}}],diagnosis:[{attemptId:a.attemptId,errors:[]}],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null};
  return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
 });}finally{console.info=old;}
 const saved=await readJob(db,job.id);assert.equal(saved.status,'succeeded',saved.error);assert.equal(calls,1);
 const grade=db.sqlite.prepare('SELECT result,score,rubric_scores FROM grades WHERE job_id=?').get(job.id);assert.equal(grade.result,'incorrect');assert.equal(grade.score,0);
 assert.ok(JSON.parse(grade.rubric_scores).every(r=>r.max>0));
 for(const code of ['auto_diagnosis','rubric_max','check_item'])assert.ok(logs.some(x=>x.includes('assess_cleanup') && x.includes(code)),code);
});

test('Queue drops only unsupported mastery proposals and saves the valid proposal on first call',async t=>{
 const {consumeOpenAi}=await import('../build/openai-queue.ts');
 const {db,lesson}=await assigned();t.after(()=>db.sqlite.close());
 await saveDraft(db,learner,lesson,{revision:0,answers:{i3:{answer:'ok lah'}}},now);
 const sub=await submitLesson(db,learner,lesson,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:'guided',itemIds:['i3']},now);
 const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'fake',AI_QUEUE:{send:async()=>{}}},job=await queueSubmission(db,env,learner,sub.id,new Date());
 let calls=0;const logs=[],original=console.info;console.info=(...a)=>logs.push(a.join(' '));
 try {await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>assert.fail()}]},env,()=> 'prompt',async(_url,request)=>{
  calls++;const body=JSON.parse(request.body),ctx=JSON.parse((typeof body.input==='string'?body.input:body.input[0].content[0].text).split('\n')[2]),a=ctx.attempts[0];
  const result={contract:'assess-result/1',summary:'',grades:[{attemptId:a.attemptId,result:'incorrect',score:0,rubricScores:a.rubric.map(r=>({criterion:r.criterion,points:0,max:r.points})),feedback:'Hãy thử lại.',correction:'',errors:[],checkItem:null}],diagnosis:[],masteryProposals:[{skillId:a.skills[0],status:'needs_review',reason:'valid proposal',evidenceAttemptIds:[a.attemptId]},{skillId:a.skills[0],status:'needs_review',reason:'private invalid',evidenceAttemptIds:['att_missing']}],errorPatternUpdates:[],reviewProposals:[],recheckDecision:null};
  return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
 });}finally{console.info=original;}
 const saved=await readJob(db,job.id);assert.equal(saved.status,'succeeded',saved.error);assert.equal(calls,1);
 assert.ok(logs.some(x=>x.includes('assess_cleanup')&&x.includes('mastery_proposal')));assert.ok(logs.every(x=>!x.includes('private invalid')));
 const state=db.sqlite.prepare('SELECT mastery_source,mastery_reason FROM skill_states WHERE skill_id=(SELECT json_extract(skill_ids,\'$[0]\') FROM attempts WHERE submission_id=?)').get(sub.id);
 assert.equal(state.mastery_source,'ai');assert.equal(state.mastery_reason,'valid proposal');
});

async function w7bDailyFixture(t, pendingAssessment = false) {
  const { db, lesson } = await assigned();
  t.after(() => db.sqlite.close());
  const before = new Date('2026-11-19T21:00:00Z'), midnight = new Date('2026-11-19T23:00:00Z');
  db.setSqlClock(before);
  const skill = db.sqlite.prepare('SELECT id FROM skills WHERE subject_id=?').get(subject).id;
  const roadmap = [{ title: 'Luyện tiếp', objective: 'Viết câu', situation: 'Công việc', skills: [skill], mode: 'new' }];
  db.sqlite.prepare('UPDATE subjects SET legacy_track=NULL,roadmap=? WHERE id=?').run(JSON.stringify(roadmap), subject);
  const submission = await submitLesson(db, learner, lesson, {
    clientSubmissionId: crypto.randomUUID(), draftRevision: 0, stage: null, itemIds: null,
    answers: { i1: { answer: '["a"]' }, i3: { answer: 'Meine private Testantwort.' } },
  }, before);
  if (!pendingAssessment) db.sqlite.prepare("UPDATE assessment_work SET phase='stopped',due_at=NULL,reason='fixture_terminal' WHERE submission_id=?").run(submission.id);
  const request = { ...input, capabilities: ['lesson-v3', 'adaptive-plan'] };
  const start = (jobId, at) => leaseJobs(db, client, { ...request, jobId }, 'test', at);
  const snapshot = async jobId => JSON.parse((await readJob(db, jobId)).context_snapshot);
  const draft = context => {
    const next = structuredClone(fixture);
    next.estMinutes = 45;
    next.kind = context.adaptive.mode === 'learn' ? 'new' : 'remediation';
    next.items.forEach((item, index) => { item.prompt += ' Tình huống mới ' + index; });
    const result = plan(context, next);
    result.subjects[0].skillChanges = [];
    return result;
  };
  return { db, lesson, submission, before, midnight, start, snapshot, draft };
}

test('W7b waits for assessment before leasing and prepares exactly once from the new revision', async t => {
  const { db, submission, lesson, before, midnight, start, snapshot, draft } = await w7bDailyFixture(t, true);
  const assessment = await queueSubmission(db, {}, learner, submission.id, before);
  assert.ok(assessment);
  const daily = await queuePreparedDaily(db, {}, learner, lesson, before);
  const observed = db.sqlite.prepare('SELECT revision FROM subjects WHERE id=?').get(subject).revision;
  const [assessLease] = await leaseJobs(db, client, { ...input, kinds: ['assess'], jobId: assessment.id }, 'test', before);
  assert.ok(assessLease);
  assert.deepEqual(await start(daily.id, before), []);
  const waiting = await readJob(db, daily.id);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.context_snapshot, null);
  assert.equal(db.sqlite.prepare('SELECT openai_calls FROM ai_jobs WHERE id=?').get(daily.id).openai_calls, 0);

  // Simulate the assessment's last write to the notebook and its terminal transition.
  db.sqlite.prepare('UPDATE subjects SET revision=revision+1 WHERE id=?').run(subject);
  db.sqlite.prepare("UPDATE ai_jobs SET status='succeeded' WHERE id=?").run(assessment.id);
  const [lease] = await start(daily.id, before);
  const context = await snapshot(daily.id);
  assert.equal(context.subjects[0].revision, observed + 1);
  let calls = 0;
  const generated = () => { calls++; return draft(context); };
  const saved = await applyResult(db, client, daily.id, lease.leaseToken, generated(), false, before);
  assert.equal(saved.outcome?.prepared, true, JSON.stringify(saved));
  await applyPreparedDaily(db, midnight);
  await queueDaily(db, {}, midnight);
  assert.equal((await readJob(db, daily.id)).status, 'succeeded');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(daily.id).n, 1);
  assert.equal(calls, 1);
});

for (const originalStatus of ['failed', 'expired', 'succeeded', 'prepared', 'failed with lesson IDs']) {
  test('W7b midnight replacement with original ' + originalStatus, async t => {
    const { db, lesson, before, midnight, start, snapshot, draft } = await w7bDailyFixture(t);
    const original = await queuePreparedDaily(db, {}, learner, lesson, before);
    if (originalStatus === 'prepared') {
      const [lease] = await start(original.id, before);
      const result = await applyResult(db, client, original.id, lease.leaseToken, draft(await snapshot(original.id)), false, before);
      assert.equal(result.outcome?.prepared, true, JSON.stringify(result));
    } else if (originalStatus === 'failed with lesson IDs') {
      // A historical outcome can retain IDs even if the lesson was later deleted.
      db.sqlite.prepare("UPDATE ai_jobs SET status='failed',outcome=? WHERE id=?")
        .run(JSON.stringify({ subjects: [{ lessonIds: ['les_aaaaaaaaaaaaaaaaaaaa'] }] }), original.id);
    } else {
      db.sqlite.prepare('UPDATE ai_jobs SET status=? WHERE id=?').run(originalStatus, original.id);
    }
    const originalRow = db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(original.id);
    const dailyJobs = () => db.sqlite.prepare("SELECT id,dedupe_key,status FROM ai_jobs WHERE subject_id=? AND learning_day='2026-11-20' ORDER BY dedupe_key").all(subject);
    await Promise.all([queueDaily(db, {}, midnight), queueDaily(db, {}, new Date(+midnight + 1000))]);
    await queueDaily(db, {}, midnight);
    const jobs = dailyJobs();
    if (originalStatus === 'failed' || originalStatus === 'expired') {
      assert.equal(jobs.length, 2);
      const replacement = jobs[1];
      assert.notEqual(replacement.id, original.id);
      assert.equal(replacement.dedupe_key, originalRow.dedupe_key + ':r1');
      // A failed replacement cannot create a third job.
      db.sqlite.prepare("UPDATE ai_jobs SET status='failed' WHERE id=?").run(replacement.id);
      await queueDaily(db, {}, midnight);
      assert.equal(dailyJobs().length, 2);
      db.sqlite.prepare("UPDATE ai_jobs SET status='queued' WHERE id=?").run(replacement.id);
      const [lease] = await start(replacement.id, midnight);
      const result = draft(await snapshot(replacement.id));
      for (let i = 0; i < 2; i++) {
        const saved = await applyResult(db, client, replacement.id, lease.leaseToken, result, false, midnight);
        assert.equal(saved.outcome?.subjects[0].lessonIds.length, 1, JSON.stringify(saved));
      }
      await queueDaily(db, {}, midnight);
      assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE subject_id=? AND slot='primary' AND assigned_date='2026-11-20'").get(subject).n, 1);
      assert.equal(dailyJobs().length, 2);
    } else {
      assert.equal(jobs.length, 1);
    }
    assert.deepEqual(db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(original.id), originalRow);
  });
}

test('W7b queue logs useful 422 and contract messages without lesson or answer text', async t => {
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  const { db, lesson, before } = await w7bDailyFixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: before });
  const queued = await queuePreparedDaily(db, {}, learner, lesson, before);
  const secret = 'Meine private Testantwort.';
  assert.equal(db.sqlite.prepare("SELECT answer FROM attempts WHERE item_id='i3'").get().answer, secret);
  const logs = [];
  t.mock.method(console, 'warn', line => logs.push(JSON.parse(line)));
  let calls = 0;
  await consumeOpenAi({ messages: [{ body: { jobId: queued.id }, ack: () => {}, retry: () => assert.fail('unexpected retry') }] },
    { DB: db, OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'fake' }, () => 'prompt', async () => {
      const context = JSON.parse((await readJob(db, queued.id)).context_snapshot);
      const result = plan(context, null);
      result.summary = 'Unpublished draft title';
      result.subjects[0].subjectId = secret;
      if (calls++ === 0) result[secret] = secret;
      return Response.json({ ...solReceipt, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
    });
  assert.equal(calls, 2);
  assert.equal((await readJob(db, queued.id)).status, 'failed');
  const contract = logs.find(entry => entry.event === 'contract_error');
  assert.equal(contract?.issues[0].message, 'Đối tượng có trường ngoài hợp đồng.');
  const dry = logs.find(entry => entry.event === 'dry_run_422');
  assert.match(dry?.issues[0].message, /Mỗi sổ trong ngữ cảnh/);
  assert.ok([...contract.issues, ...dry.issues].every(issue => issue.message.length <= 160));
  assert.ok(!JSON.stringify(logs).includes(secret));
  assert.ok(!JSON.stringify(logs).includes('Unpublished draft title'));
});

for (const changeAt of ['revision before OpenAI', 'slot before OpenAI', 'revision during prepared save']) {
  test('W7b handles a changed ' + changeAt, async t => {
    const { consumeOpenAi } = await import('../build/openai-queue.ts');
    const { db, lesson, before, midnight, start, snapshot, draft } = await w7bDailyFixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: before });
    const job = await queuePreparedDaily(db, {}, learner, lesson, before);
    const reserveSql = 'UPDATE ai_jobs SET openai_calls=openai_calls+1';
    const saveSql = 'INSERT OR IGNORE INTO prepared_daily_plans';
    const beforeCall = changeAt.endsWith('before OpenAI');
    const realPrepare = db.prepare.bind(db);
    const logs = [];
    t.mock.method(console, 'warn', line => logs.push(JSON.parse(line)));
    let changed = false;
    t.mock.method(db, 'prepare', sql => {
      if (!changed && sql.startsWith(beforeCall ? reserveSql : saveSql)) {
        changed = true;
        if (changeAt.startsWith('slot'))
          db.sqlite.prepare("UPDATE learning_lessons SET assigned_date='2026-11-20' WHERE id=?").run(lesson);
        else db.sqlite.prepare('UPDATE subjects SET revision=revision+1 WHERE id=?').run(subject);
      }
      return realPrepare(sql);
    });
    let calls = 0, ack = 0, retry = 0;
    await consumeOpenAi({ messages: [{ body: { jobId: job.id }, ack: () => ack++, retry: () => retry++ }] },
      { DB: db, OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'fake' }, () => 'prompt', async () => {
        calls++;
        const context = await snapshot(job.id);
        const result = plan(context, null);
        result.subjects[0].openingSteps = Array.from({ length: 5 }, (_, index) => ({
          title: 'Bước luyện thử ' + index, objective: 'Viết câu', situation: 'Công việc',
          skills: [context.subjects[0].skills[0].skillId], band: 2, kind: 'new',
        }));
        return Response.json({ ...solReceipt, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
      });
    const stale = await readJob(db, job.id);
    assert.ok(changed, JSON.stringify(logs));
    assert.equal(calls, beforeCall ? 0 : 1);
    assert.equal(db.sqlite.prepare('SELECT openai_calls FROM ai_jobs WHERE id=?').get(job.id).openai_calls, calls);
    assert.equal(retry, beforeCall ? 1 : 0);
    assert.equal(ack, beforeCall ? 0 : 1);
    assert.equal(stale.status, beforeCall ? 'queued' : 'failed');
    assert.match(stale.error, /ngữ cảnh mới/);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans').get().n, 0);
    assert.ok(!logs.some(entry => entry.event === 'queue_exception'), JSON.stringify(logs));

    if (!beforeCall) await queueDaily(db, {}, midnight);
    const next = beforeCall ? job : db.sqlite.prepare("SELECT id FROM ai_jobs WHERE dedupe_key LIKE '%:r1'").get();
    const at = beforeCall ? before : midnight;
    if (changeAt.startsWith('slot'))
      db.sqlite.prepare("UPDATE learning_lessons SET assigned_date='2026-11-19' WHERE id=?").run(lesson);
    const [lease] = await start(next.id, at);
    const fresh = await snapshot(next.id);
    assert.notEqual(fresh.contextHash, JSON.parse(stale.context_snapshot).contextHash);
    const saved = await applyResult(db, client, next.id, lease.leaseToken, draft(fresh), false, at);
    assert.equal(saved.status, 200, JSON.stringify(saved));
    await applyPreparedDaily(db, midnight);
    assert.equal((await readJob(db, next.id)).status, 'succeeded');
    assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE slot='primary' AND assigned_date='2026-11-20'").get().n, 1);
  });
}

test('W7b repair identifies the duplicate question and the daily practice kind before dry-run', async t => {
  const { db, lesson, before, start, snapshot, draft } = await w7bDailyFixture(t);
  const job = await queuePreparedDaily(db, {}, learner, lesson, before);
  const [lease] = await start(job.id, before);
  const context = await snapshot(job.id);
  context.adaptive = { ...context.adaptive, mode: 'practice' };
  const corrected = draft(context);
  const primary = corrected.subjects[0].primaryLesson;
  primary.kind = 'review';
  primary.gradingMode = 'whole-lesson';
  const sample = primary.items.find(item => item.rubric);
  primary.items = Array.from({ length: 15 }, (_, index) => ({
    ...sample, id: 'i' + (index + 1), prompt: 'Tình huống thử ' + index, estMinutes: 3,
  }));
  primary.stages = [{ stage: 'independent', itemIds: primary.items.map(item => item.id) }];
  const broken = structuredClone(corrected);
  broken.subjects[0].primaryLesson.kind = 'new';
  broken.subjects[0].primaryLesson.items[6].prompt = primary.items[0].prompt;
  const logs = [];
  const submitted = [];
  const prompts = [];
  const hub = {
    context: async () => context,
    result: async (_lease, result, dry) => { submitted.push({ result, dry }); return { status: 200 }; },
    state: async () => ({ status: 'prepared' }),
  };
  const engine = {
    name: 'openai', queueVision: true,
    run: async ({ user, schema }) => {
      prompts.push(user);
      assert.deepEqual(schema.properties.subjects.items.properties.primaryLesson.anyOf[0].properties.kind.enum, ['review', 'remediation']);
      return { json: prompts.length === 1 ? broken : corrected, usage: corrected.usage };
    },
  };
  const output = await processJob(hub, lease, engine, { getPrompt: () => 'prompt', log: entry => logs.push(entry) });
  assert.equal(output.status, 'prepared');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /kind review hoặc remediation/);
  assert.match(prompts[1], /\/subjects\/0\/primaryLesson\/items\/6\/prompt/);
  assert.deepEqual(submitted.map(entry => entry.dry), [true, false]);
  assert.ok(submitted.every(entry => entry.result.subjects[0].primaryLesson.kind === 'review'));
  assert.match(logs.find(entry => entry.event === 'local_duplicates').errors[0].message, /Câu trùng/);
  assert.match(logs.find(entry => entry.event === 'plan_validation_error').errors[0].message, /review hoặc remediation/);
});

test('language planning uses persisted intent and canonical German keeps the legacy planning contract',async t=>{
  for (const [legacyTrack,purpose,language,title,expectedFramework] of [
    ['Deutsch',null,null,'Thư viện','de-cefr'],
    [null,'language','zh-CN','Ga tàu',null],
    [null,'knowledge',null,'Tim mạch',null],
    [null,null,null,'HSK chưa xác minh',null],
  ]) {
    const db=seed();
    t.after(()=>db.sqlite.close());
    db.sqlite.prepare('UPDATE subjects SET legacy_track=?,learning_purpose=?,target_language=?,title=? WHERE id=?')
      .run(legacyTrack,purpose,language,title,subject);
    grantVerifiedPlannerSpeaking(db,learner);
    const queued=await enqueue(db,{}, {learnerId:learner,kind:'plan',purpose:'daily',subjectId:subject},now);
    const [lease]=await leaseJobs(db,client,{
      ...input,capabilities:['lesson-v3','adaptive-plan','language-plan-v1','language-scenario-v1','language-journey-v1'],
    },'test',now,verifiedSpeakingPlanner);
    assert.equal(lease.jobId,queued.id);
    const job=await readJob(db,queued.id);
    const context=JSON.parse(job.context_snapshot);
    assert.equal(Boolean(context.languagePlan),Boolean(language));
    if (language) {
      assert.equal(context.languagePlan.targetLanguage,language);
      assert.equal(context.languagePlan.speakingLocale,language);
    }
    if (expectedFramework) assert.equal(context.subjects[0].framework.key,expectedFramework);
    assert.deepEqual({...db.sqlite.prepare('SELECT learning_purpose,target_language FROM subjects WHERE id=?').get(subject)},
      {learning_purpose:purpose,target_language:language});
  }
});

test('ordinary knowledge daily native timeout envelope', async t => {
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  const { requestDailyNotebookPlan } = await import('../lib/ai-jobs/request-daily-plan.ts');
  const { systemPrompt } = await import('../lib/ai/job.mjs');
  const { db, lesson, before, midnight } = await w7bDailyFixture(t);
  db.sqlite.prepare("UPDATE subjects SET learning_purpose='knowledge' WHERE id=?").run(subject);
  const outbox = [];
  const env = { DB:db, OPENAI_ENABLED:'true', OPENAI_API_KEY:'synthetic',
    AI_QUEUE:{send:async ({jobId}) => outbox.push(jobId)} };
  const measure = [];
  t.mock.timers.enable({apis:['Date'],now:before});
  for (let day = 0; day < 4; day++) {
    const at = new Date(+(day === 0 ? before : midnight) + day * 86400000);
    t.mock.timers.setTime(+at);
    db.setSqlClock(at);
    const job = day === 0 ? await queuePreparedDaily(db,env,learner,lesson,at)
      : (await queueDaily(db,env,at), await requestDailyNotebookPlan(db,env,learner,subject,at));
    let calls = 0, acknowledgements = 0;
    await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>acknowledgements++,
      retry:()=>assert.fail('Spent timeout delivery should settle')}]},env,systemPrompt,async (url, init) => {
      assert.equal(url,'https://api.openai.com/v1/responses');
      const body = JSON.parse(init.body);
      const schema = body.input.split('\n')[1];
      const context = body.input.split('\n<context>\n')[1].split('\n</context>')[0];
      measure.push({requestBytes:Buffer.byteLength(init.body), instructionsBytes:Buffer.byteLength(body.instructions),
        schemaBytes:Buffer.byteLength(schema), contextBytes:Buffer.byteLength(context),
        effort:body.reasoning.effort, outputCap:body.max_output_tokens});
      calls++;
      t.mock.timers.setTime(+at + 98000);
      throw new DOMException('Synthetic timeout','TimeoutError');
    });
    const row = await readJob(db,job.id);
    assert.equal(calls,1);
    assert.equal(acknowledgements,1);
    assert.equal(row.status,'failed');
    assert.equal(row.error,'OpenAI request timed out');
    assert.equal(row.validation_failures,0);
    assert.equal(row.result_hash,null);
    assert.equal(row.outcome,null);
    assert.equal(db.sqlite.prepare('SELECT openai_calls FROM ai_jobs WHERE id=?').get(job.id).openai_calls,1);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans WHERE job_id=?').get(job.id).n,0);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(job.id).n,0);
    assert.equal(Date.parse(row.finished_at) - +at,98000);
  }
  assert.equal(outbox.length,4);
  console.info(JSON.stringify({scenario:'synthetic ordinary daily request envelope',simulatedMs:98000,measure}));
});

async function dailyTimeoutFixture(t, { prewarm = false } = {}) {
  const { db, lesson, before, midnight } = await w7bDailyFixture(t);
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  const { readDailyNotebookPlan, requestDailyNotebookPlan } = await import('../lib/ai-jobs/request-daily-plan.ts');
  db.sqlite.prepare("UPDATE subjects SET learning_purpose='knowledge' WHERE id=?").run(subject);
  const outbox = [];
  const env = { DB:db, OPENAI_ENABLED:'true', OPENAI_API_KEY:'synthetic',
    AI_QUEUE:{send:async ({jobId}) => outbox.push(jobId)} };
  const time = at => {
    t.mock.timers.setTime(+at);
    db.setSqlClock(at);
  };
  t.mock.timers.enable({apis:['Date'],now:prewarm ? before : midnight});
  time(prewarm ? before : midnight);
  const day = '2026-11-20';
  const original = prewarm ? await queuePreparedDaily(db,env,learner,lesson,before)
    : (await queueDaily(db,env,midnight), await readDailyNotebookPlan(db,learner,subject,day));
  const consume = (id, fetcher) => consumeOpenAi({messages:[{body:{jobId:id},ack:()=>{},
    retry:()=>assert.fail('Unexpected retry')} ]},env,()=>'Prompt thử',fetcher);
  const timeout = async () => { throw new DOMException('Synthetic timeout','TimeoutError'); };
  await consume(original.id,timeout);
  const parent = db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(original.id);
  const intent = {id:parent.id,day};
  const retry = (bindings = env, at = midnight) => requestDailyNotebookPlan(db,bindings,learner,subject,at,intent);
  return { db, lesson, midnight, before, day, env, outbox, time, parent, consume, timeout, retry, intent,
    read:() => readDailyNotebookPlan(db,learner,subject,day), requestDailyNotebookPlan };
}

test('ordinary timeout prewarm is hidden until cutoff and owner and midnight share one dispatch and receipt', async t => {
  const f = await dailyTimeoutFixture(t,{prewarm:true});
  assert.equal(await f.requestDailyNotebookPlan(f.db,f.env,learner,subject,f.before,f.intent).catch(e=>e.status),409);
  assert.equal((await f.read()).retryableTimeout,undefined);
  assert.equal((await queuePreparedDaily(f.db,f.env,learner,f.lesson,new Date(+f.before+1000))).id,f.parent.id);
  f.time(f.midnight);
  assert.equal((await f.read()).retryableTimeout,true);
  assert.equal((await f.requestDailyNotebookPlan(f.db,f.env,learner,subject,f.midnight)).id,f.parent.id);
  const [a,b] = await Promise.all([f.retry(),f.retry(),queueDaily(f.db,f.env,f.midnight),queueDaily(f.db,f.env,f.midnight)]);
  assert.equal(a.id,b.id);
  assert.equal(a.replaces,f.parent.id);
  const row = () => f.db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(a.id);
  assert.equal(row().dedupe_key,f.parent.dedupe_key+':r1');
  assert.equal(row().openai_calls,0);
  assert.equal(row().validation_failures,0);
  assert.deepEqual(f.outbox,[f.parent.id,a.id]);
  assert.deepEqual(f.db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(f.parent.id),f.parent);
  // A later original timestamp must not hide a replacement receipt.
  f.db.sqlite.prepare('UPDATE ai_jobs SET created_at=? WHERE id=?').run(new Date(+f.midnight+1000).toISOString(), f.parent.id);
  assert.equal((await f.read()).id,a.id);
  let replacementCalls=0;
  await f.consume(a.id,async () => {
    replacementCalls++;
    return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:'{}'}]}]});
  });
  await f.consume(a.id,async () => assert.fail('Paid replacement must not call again'));
  assert.equal(replacementCalls,1);
  assert.equal(row().openai_calls+f.parent.openai_calls,2);
  assert.equal(row().status,'failed');
  assert.deepEqual(await queueDaily(f.db,f.env,f.midnight),{subjects:0,failed:0});
  assert.equal((await f.retry()).id,a.id);
  const tomorrow = new Date(+f.midnight+86400000);
  f.time(tomorrow);
  await assert.rejects(f.retry(f.env,tomorrow),e=>e.status===409);
  assert.equal(f.outbox.length,2);
  await queueDaily(f.db,f.env,tomorrow);
  assert.equal(f.outbox.length,3);
  assert.notEqual(f.outbox[2],a.id);
});

test('ordinary timeout recovery observes day and cap, and denies stale or non-owner requests', async t => {
  const f = await dailyTimeoutFixture(t);
  assert.equal((await f.read()).retryableTimeout,true);
  await assert.rejects(f.retry({...f.env,OPENAI_ENABLED:'false'}),e=>e.status===503);
  await assert.rejects(f.retry({...f.env,AI_JOBS_DAILY_CAP:'1'}),e=>e.status===429);
  await assert.rejects(f.requestDailyNotebookPlan(f.db,f.env,'synthetic-other-owner',subject,f.midnight,f.intent),e=>e.status===404);
  await assert.rejects(f.requestDailyNotebookPlan(f.db,f.env,learner,subject,f.midnight,{...f.intent,id:'job_00000000000000000000'}),e=>e.status===409);
  f.db.sqlite.prepare("UPDATE subjects SET status='paused' WHERE id=?").run(subject);
  await assert.rejects(f.retry(),e=>e.status===409);
  assert.equal(f.outbox.length,1);
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE dedupe_key LIKE '%:r1'").get().n,0);
});

for (const [label, change] of [
  ['another error', "UPDATE ai_jobs SET error='OpenAI HTTP 500' WHERE id=?"],
  ['two paid calls', 'UPDATE ai_jobs SET openai_calls=2 WHERE id=?'],
  ['validation strike', 'UPDATE ai_jobs SET validation_failures=1 WHERE id=?'],
  ['outcome', "UPDATE ai_jobs SET outcome='{}' WHERE id=?"],
  ['result hash', "UPDATE ai_jobs SET result_hash='synthetic' WHERE id=?"],
  ['apply claim', "UPDATE ai_jobs SET apply_token='synthetic' WHERE id=?"],
  ['prepared draft', "INSERT INTO prepared_daily_plans(job_id,result,result_hash,created_at) VALUES(?,'{}','synthetic','t')"],
  ['non-native lease', "UPDATE ai_jobs SET lease_client_id='synthetic-runner' WHERE id=?"],
  ['manual run', "UPDATE ai_jobs SET dedupe_key=dedupe_key||':manual:synthetic' WHERE id=?"],
  ['replacement', "UPDATE ai_jobs SET dedupe_key=dedupe_key||':r1' WHERE id=?"],
  ['Goal writer history', `INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,assignment_protocol)
    SELECT 'job_00000000000000000000',kind,'initial',trigger,learner_id,subject_id,learning_day,priority,'failed',
      'synthetic-goal-history',created_at,updated_at,expires_at,1 FROM ai_jobs WHERE id=?`],
  ['split plan', "UPDATE ai_jobs SET language_plan=1 WHERE id=?"],
  ['source review pending', 'UPDATE subjects SET source_scope_review_pending=1 WHERE id=(SELECT subject_id FROM ai_jobs WHERE id=?)'],
  ['legacy notebook', "UPDATE subjects SET legacy_track='Deutsch' WHERE id=(SELECT subject_id FROM ai_jobs WHERE id=?)"],
  ['late submission', "UPDATE submissions SET created_at='2026-11-19T23:00:00.000Z' WHERE lesson_id=(SELECT ref_id FROM ai_jobs WHERE id=?)"],
  ['saved primary', "UPDATE learning_lessons SET assigned_date='2026-11-20' WHERE subject_id=(SELECT subject_id FROM ai_jobs WHERE id=?)"],
  ['saved origin lesson', "UPDATE learning_lessons SET origin_job_id=?"],
  ['competing slot job', `INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    SELECT 'job_00000000000000000000',kind,purpose,trigger,learner_id,subject_id,learning_day,priority,'queued',
      'synthetic-competing-job',created_at,updated_at,expires_at FROM ai_jobs WHERE id=?`],
]) test('ordinary timeout rejects ' + label,async t => {
  const f = await dailyTimeoutFixture(t,{prewarm:label==='late submission'});
  f.time(f.midnight);
  f.db.sqlite.prepare(change).run(f.parent.id);
  const jobs = () => f.db.sqlite.prepare('SELECT * FROM ai_jobs ORDER BY id').all();
  const prior = jobs();
  const status = label==='legacy notebook' ? 404 : 409;
  await assert.rejects(f.retry(),e=>e.status===status);
  assert.deepEqual(jobs(),prior);
  assert.equal(f.outbox.length,1);
});

for (const action of ['delete','key','status','outcome','clock','lost response']) test('ordinary timeout INSERT rechecks parent after ' + action, async t => {
  const f = await dailyTimeoutFixture(t);
  const prepare = f.db.prepare;
  f.db.prepare = sql => {
    const insertion = sql.includes('INSERT OR IGNORE INTO ai_jobs');
    if (insertion && action==='clock') f.time(new Date(+f.midnight+86400000));
    const statement = prepare(sql);
    if (!insertion) return statement;
    const run = statement.run;
    statement.run = async () => {
      if (action==='delete') f.db.sqlite.prepare('DELETE FROM ai_jobs WHERE id=?').run(f.parent.id);
      if (action==='key') f.db.sqlite.prepare("UPDATE ai_jobs SET dedupe_key=dedupe_key||':changed' WHERE id=?").run(f.parent.id);
      if (action==='status') f.db.sqlite.prepare("UPDATE ai_jobs SET status='leased' WHERE id=?").run(f.parent.id);
      if (action==='outcome') f.db.sqlite.prepare("UPDATE ai_jobs SET outcome='{}' WHERE id=?").run(f.parent.id);
      const saved = await run();
      if (action==='lost response') throw new Error('Synthetic loss of committed response');
      return saved;
    };
    return statement;
  };
  if (action==='lost response') {
    const saved = await f.retry();
    assert.equal((await f.retry()).id,saved.id);
    assert.deepEqual(f.outbox,[f.parent.id]);
  } else {
    await assert.rejects(f.retry(),e=>e.status===409);
    assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE dedupe_key LIKE '%:r1'").get().n,0);
  }
  assert.equal(f.outbox.length,1);
});

for (const change of ['none','parent','cutoff during call','cutoff at apply claim','flag during call']) test(change==='none'
  ? 'ordinary timeout replacement saves one verified primary and leaves the other track unchanged'
  : 'ordinary timeout replacement rejects '+change+' after a valid response', async t => {
  const f = await dailyTimeoutFixture(t);
  const second = 'sub_00000000000000000000';
  f.db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,created_by,created_at,updated_at,legacy_track)
    VALUES(?,?,'Sổ đối chứng','skill','active','Sổ tổng hợp',?,'t','t','AI')`).run(second,learner,learner);
  f.db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,slot,est_minutes)
    VALUES('les_00000000000000000000',?,?,?,'2026-11-18','t','3','primary',45)`).run(learner,second,JSON.stringify(fixture));
  const historical = () => f.db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=? OR subject_id=? ORDER BY id').all(f.lesson,second);
  const prior = historical();
  await beginDailyCron(f.db,f.env,f.midnight);
  const queued = await f.retry();
  let providerCalls=0, lostCommitResponse=false;
  const delaySubmission = () => f.db.sqlite.prepare('UPDATE submissions SET created_at=? WHERE lesson_id=?')
    .run(f.midnight.toISOString(),f.lesson);
  const batch = f.db.batch;
  f.db.batch = async statements => {
    if (change==='cutoff at apply claim' && statements.some(statement=>statement.sql.includes('cost_usd='))) delaySubmission();
    const saved = await batch(statements);
    if (!lostCommitResponse && statements.some(statement=>statement.sql.includes('SET status=CASE WHEN') &&
      statement.sql.includes('cost_usd='))) {
      lostCommitResponse=true;
      throw new Error('Synthetic loss of committed lesson response');
    }
    return saved;
  };
  await f.consume(queued.id,async (_url, init) => {
    providerCalls++;
    const request = JSON.parse(init.body);
    const schema = JSON.parse(request.input.split('\n')[1]);
    assert.deepEqual(schema.properties.subjects.items.properties.reviewSet,{type:'null'});
    assert.deepEqual(schema.properties.explorations,{type:'array',maxItems:0});
    assert.equal(request.reasoning.effort,'medium');
    assert.equal(request.max_output_tokens,16000);
    const current = await readJob(f.db,queued.id);
    const context = JSON.parse(current.context_snapshot);
    const next = {...structuredClone(fixture), gradingMode:'whole-lesson', estMinutes:45};
    const short = fixture.items.find(item => item.input==='short' && item.rubric);
    const long = fixture.items.find(item => item.input==='long');
    next.kind = context.adaptive.mode==='learn' ? 'new' : context.adaptive.mode==='review' ? 'review' : 'remediation';
    next.items = Array.from({length:18},(_,index) => {
      const sample = index<3 ? long : short;
      return {...sample,id:'i'+(index+1),prompt:sample.prompt+' Tình huống mới số '+(index+1),estMinutes:index<3 ? 5 : 2};
    });
    next.stages = [{stage:'independent',itemIds:next.items.map(item => item.id)}];
    const result = plan(context,next);
    const entry = result.subjects[0];
    entry.skillChanges=[];
    if (context.adaptive.roadmapTask==='replan') entry.openingSteps = Array.from({length:5}, (_,i) => ({
      title:'Bước tổng hợp '+(i+1), objective:'Mục tiêu tổng hợp '+(i+1), situation:'Tình huống thử',
      skills:[context.subjects[0].skills[0].skillId], requires:[], band:2, kind:'mixed',
    }));
    if (change==='parent') f.db.sqlite.prepare("UPDATE ai_jobs SET outcome='{}' WHERE id=?").run(f.parent.id);
    if (change==='cutoff during call') delaySubmission();
    if (change==='flag during call') f.env.OPENAI_ENABLED='false';
    return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
  });
  const job = await readJob(f.db,queued.id);
  if (change!=='none') {
    assert.equal(providerCalls,1);
    assert.equal(job.status,'failed');
    assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(queued.id).n,0);
    assert.deepEqual(historical(),prior);
    return;
  }
  assert.equal(job.status,'succeeded',JSON.stringify({error:job.error,outcome:job.outcome}));
  const receipt = await f.read();
  const saved = f.db.sqlite.prepare("SELECT id FROM learning_lessons WHERE subject_id=? AND slot='primary' AND assigned_date=? AND origin_job_id=?")
    .all(subject,f.day,queued.id).map(row=>row.id);
  assert.equal(saved.length,1);
  assert.deepEqual(receipt.lessonIds,saved);
  assert.deepEqual(JSON.parse(job.outcome).subjects[0].lessonIds,saved);
  assert.deepEqual(historical(),prior);
  assert.equal(providerCalls,1);
  assert.equal(lostCommitResponse,true);
  assert.equal(job.openai_calls,1);
  assert.deepEqual(f.db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(f.parent.id),f.parent);
  await f.consume(queued.id,async () => assert.fail('Completed receipt must not call again'));
  await finishDailyCron(f.db,f.midnight,false);
  await reconcileDailyCron(f.db,f.midnight);
  const journal = JSON.parse(f.db.sqlite.prepare('SELECT outcome FROM daily_cron_runs WHERE learning_day=?').get(f.day).outcome);
  assert.equal(journal.subjects.find(row=>row.subjectId===second).status,'unchanged');
  assert.equal(journal.subjects.find(row=>row.subjectId===subject).lessonId,saved[0]);
});


test('ordinary midnight timeout has no automatic later sweep and a spent replacement lease cannot fetch again', async t => {
  const f = await dailyTimeoutFixture(t);
  await beginDailyCron(f.db,f.env,f.midnight);
  const later = new Date(+f.midnight+300000);
  f.time(later);
  await recoverFailedPreparedDaily(f.db,f.env,later);
  await recoverDailyFromSnapshot(f.db,f.env,later);
  assert.equal(f.outbox.length,1);
  const retry = await f.retry(f.env,later);
  // A crash after reservation left a paid lease without a committed result.
  f.db.sqlite.prepare(`UPDATE ai_jobs SET status='leased',lease_client_id='openai-staging',lease_expires_at=?,openai_calls=1
    WHERE id=?`).run(new Date(+later-1000).toISOString(),retry.id);
  await f.consume(retry.id,async () => assert.fail('Expired paid lease must not call again'));
  assert.equal((await readJob(f.db,retry.id)).status,'failed');
  assert.equal((await readJob(f.db,retry.id)).openai_calls,1);
});

test('ordinary timeout replacement fences a stale parent before call',async t => {
  const f = await dailyTimeoutFixture(t);
  const retry = await f.retry();
  f.db.sqlite.prepare("UPDATE ai_jobs SET outcome='{}' WHERE id=?").run(f.parent.id);
  await f.consume(retry.id,async () => assert.fail('Changed parent must not spend a call'));
  const current = await readJob(f.db,retry.id);
  assert.equal(current.status,'failed');
  assert.equal(current.openai_calls,0);
});


for (const generic of [false,true]) test('ordinary daily replacement fences cutoff in reserve statement '+(generic?'(generic)':'(explicit)'), async t => {
  const f = await dailyTimeoutFixture(t);
  let replacement;
  if (generic) {
    f.db.sqlite.prepare("UPDATE ai_jobs SET error='OpenAI HTTP 500' WHERE id=?").run(f.parent.id);
    await queueDaily(f.db,f.env,f.midnight);
    replacement=await f.read();
  } else replacement=await f.retry();
  assert.equal(replacement.replaces,f.parent.id);
  const prepare=f.db.prepare;
  f.db.prepare=sql=>{
    const statement=prepare(sql);
    if (sql.includes('UPDATE ai_jobs SET openai_calls=openai_calls+1')) {
      const run=statement.run;
      statement.run=async()=>{
        f.db.sqlite.prepare('UPDATE submissions SET created_at=? WHERE lesson_id=?').run(f.midnight.toISOString(),f.lesson);
        return run();
      };
    }
    return statement;
  };
  await f.consume(replacement.id,async()=>assert.fail('Reservation must recheck the current cutoff'));
  const current=await readJob(f.db,replacement.id);
  assert.equal(current.openai_calls,0);
  assert.equal(current.status,'failed');
  assert.equal(current.outcome,null);
});

test('ordinary daily malformed prewarm then repair timeout exhausts the pair before midnight', async t => {
  const { db,before,midnight,lesson }=await w7bDailyFixture(t);
  const { consumeOpenAi }=await import('../build/openai-queue.ts');
  db.sqlite.prepare("UPDATE subjects SET learning_purpose='knowledge' WHERE id=?").run(subject);
  const outbox=[];
  const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic',AI_QUEUE:{send:async x=>outbox.push(x.jobId)}};
  t.mock.timers.enable({apis:['Date'],now:before});
  const parent=await queuePreparedDaily(db,env,learner,lesson,before);
  let calls=0;
  await consumeOpenAi({messages:[{body:{jobId:parent.id},ack(){},retry:()=>assert.fail('paid parent retry')}]},env,()=>'Synthetic',async()=>{
    if (++calls===2) throw new DOMException('Synthetic timeout','TimeoutError');
    return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:'{}'}]}]});
  });
  assert.equal(calls,2);
  assert.equal((await readJob(db,parent.id)).openai_calls,2);
  t.mock.timers.setTime(+midnight);db.setSqlClock(midnight);
  assert.equal((await queueDaily(db,env,midnight)).subjects,0);
  assert.deepEqual(outbox,[parent.id]);
});

for (const parentSpend of [0,1,2]) test('ordinary generic midnight and redelivery respect pair cap with parent spend '+parentSpend, async t => {
  const f=await dailyTimeoutFixture(t,{prewarm:true});
  f.time(f.midnight);
  f.db.sqlite.prepare("UPDATE ai_jobs SET error='Synthetic other terminal reason',openai_calls=? WHERE id=?").run(parentSpend,f.parent.id);
  if (parentSpend===2) {
    // A generic row already queued by the predecessor before the correction.
    f.db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,
      status,dedupe_key,created_at,updated_at,expires_at,adaptive)
      SELECT 'job_00000000000000000000',kind,purpose,trigger,learner_id,subject_id,learning_day,priority,
        'queued',dedupe_key||':r1',created_at,updated_at,expires_at,adaptive FROM ai_jobs WHERE id=?`).run(f.parent.id);
  } else {
    await Promise.all([queueDaily(f.db,f.env,f.midnight),queueDaily(f.db,f.env,f.midnight)]);
    assert.equal(f.outbox.length,2);
  }
  const replacement=await f.read();
  assert.equal(replacement.replaces,f.parent.id);
  let paid=0;
  const malformed=async()=>{paid++;return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:'{}'}]}]});};
  await f.consume(replacement.id,malformed);
  await f.consume(replacement.id,malformed);
  const child=await readJob(f.db,replacement.id);
  assert.equal(child.status,'failed');
  assert.equal(paid,2-parentSpend);
  assert.equal(child.openai_calls+parentSpend,2);
  assert.equal((await queueDaily(f.db,f.env,f.midnight)).subjects,0);
});

test('ordinary generic nightly replacement leases and saves through the non-OpenAI runner with native AI off', async t => {
  const f=await dailyTimeoutFixture(t,{prewarm:true});
  f.time(f.midnight);
  const historical=()=>f.db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(f.lesson);
  const prior=historical();
  f.db.sqlite.prepare("UPDATE ai_jobs SET error='Synthetic runner failed',lease_client_id=?,openai_calls=0 WHERE id=?")
    .run(client.id,f.parent.id);
  const parent=await readJob(f.db,f.parent.id);
  const off={...f.env,OPENAI_ENABLED:'false'};
  assert.deepEqual(await queueDaily(f.db,off,f.midnight),{subjects:1,failed:0});
  const replacement=await f.read();
  const leaseInput={...input,jobId:replacement.id,capabilities:['lesson-v3','adaptive-plan']};
  assert.equal(replacement.replaces,parent.id);
  assert.deepEqual(await leaseJobs(f.db,client,leaseInput,'test',f.midnight,f.env),[]);
  const [lease]=await leaseJobs(f.db,client,leaseInput,'test',f.midnight,off);
  assert.equal(lease?.jobId,replacement.id);
  assert.deepEqual(await leaseJobs(f.db,client,leaseInput,'test',f.midnight,off),[]);
  const context=JSON.parse((await readJob(f.db,replacement.id)).context_snapshot);
  const next=structuredClone(fixture);
  next.estMinutes=45;
  next.kind=context.adaptive.mode==='learn'?'new':context.adaptive.mode==='review'?'review':'remediation';
  next.items.forEach((item,index)=>{item.prompt+=' Ví dụ thử mới '+index;});
  const result=plan(context,next);
  result.subjects[0].skillChanges=[];
  const saved=await applyResult(f.db,client,replacement.id,lease.leaseToken,result,false,f.midnight);
  assert.equal(saved.status,200,JSON.stringify(saved));
  const receipt=await f.read();
  assert.equal(receipt.status,'succeeded');
  assert.equal(receipt.lessonIds.length,1);
  assert.deepEqual(receipt.lessonIds,saved.outcome.subjects[0].lessonIds);
  assert.deepEqual(historical(),prior);
  assert.deepEqual(await readJob(f.db,parent.id),parent);
  assert.equal((await readJob(f.db,replacement.id)).openai_calls,0);
});

test('ordinary explicit native timeout replacement stays unavailable to another runner when native AI is off', async t => {
  const f=await dailyTimeoutFixture(t);
  const replacement=await f.retry();
  const leaseInput={...input,jobId:replacement.id,capabilities:['lesson-v3','adaptive-plan']};
  assert.deepEqual(await leaseJobs(f.db,client,leaseInput,'test',f.midnight,{...f.env,OPENAI_ENABLED:'false'}),[]);
  assert.equal((await readJob(f.db,replacement.id)).status,'queued');
});

function goalWireContext(init) {
  const {input}=JSON.parse(init.body);
  return JSON.parse(input.split('<context>\n')[1].split('\n</context>')[0]);
}

function malformedGoalResponse() {
  return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:'{}'}]}]});
}

const paidGoalFailures = {
  generic: {error:'Runner báo thất bại',calls:1,respond:()=>Response.json({
    ...solReceipt,usage:{...solReceipt.usage,output_tokens:0},
  })},
  incomplete: {error:'OpenAI response status: incomplete (max_output_tokens)',calls:1,respond:()=>Response.json({
    ...solReceipt,status:'incomplete',incomplete_details:{reason:'max_output_tokens'},
  })},
  invalid: {error:'Runner báo thất bại',calls:1,respond:malformedGoalResponse},
  transport: {error:'OpenAI request transport failed',calls:1,respond:async()=>{throw new TypeError('Synthetic lost response');}},
};

async function goalTimeoutFixture(t, { prewarm = false, staleInitial = false, paidFailure, queuedOnly = false } = {}) {
  const prior = await w7bDailyFixture(t);
  const { db, lesson, before, midnight } = prior;
  const { consumeOpenAi } = await import('../build/openai-queue.ts');
  const { requestGoalDailyPlan } = await import('../lib/ai-jobs/request-daily-plan.ts');
  db.sqlite.function('goal_test_now', () => new Date().toISOString());
  const guards = readFileSync(new URL('../drizzle/0107_goal_daily_timeout.sql', import.meta.url), 'utf8');
  db.sqlite.exec(guards.replaceAll("'now'", 'goal_test_now()'));
  db.sqlite.prepare("UPDATE subjects SET learning_purpose='knowledge' WHERE id=?").run(subject);
  db.sqlite.prepare("UPDATE learning_lessons SET assigned_date='2026-11-18' WHERE id=?").run(lesson);
  const graded = db.sqlite.prepare(`SELECT a.id AS attempt,g.id AS grade,s.id AS skill FROM attempts a
    JOIN grades g ON g.id=a.current_grade_id JOIN skills s ON s.subject_id=a.subject_id
    WHERE a.lesson_id=? LIMIT 1`).get(lesson);
  assert.ok(graded,'fixture needs a previously graded answer');
  db.sqlite.prepare("UPDATE grades SET errors=? WHERE id=?")
    .run(JSON.stringify([{label:'Sai tổng đối chiếu',category:'application'}]),graded.grade);
  db.sqlite.prepare(`INSERT INTO error_patterns(id,learner_id,subject_id,skill_id,label,label_norm,category,confidence,status,
    occurrences,days_seen,example_attempt_ids,first_seen_at,last_seen_at) VALUES('err_synthetic',?,?,?,'Sai tổng đối chiếu',
    'sai tổng đối chiếu','application','confirmed','open',2,2,?,'2026-11-18','2026-11-19')`)
    .run(learner,subject,graded.skill,JSON.stringify([graded.attempt]));
  const outbox = [];
  const env = {
    DB: db, OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'synthetic', GOAL_ASSIGNMENT_DAILY_FROM_DAY: '2026-11-20',
    AI_QUEUE: {send: async ({jobId}) => outbox.push(jobId)},
  };
  t.mock.timers.enable({apis: ['Date'], now: prewarm ? before : midnight});
  const time = at => {
    t.mock.timers.setTime(+at);
    db.setSqlClock(at);
  };
  time(prewarm ? before : midnight);
  const day = '2026-11-20';
  let finishStaleCron;
  if (staleInitial) {
    const prepare=db.prepare;
    let entered, release;
    const atInsert=new Promise(resolve=>{entered=resolve;});
    const waiting=new Promise(resolve=>{release=resolve;});
    t.after(release);
    db.prepare=sql=>{
      const statement=prepare(sql);
      if (sql.includes('INSERT OR IGNORE INTO ai_jobs')) {
        db.prepare=prepare;
        const run=statement.run;
        statement.run=async()=>{entered();await waiting;return run();};
      }
      return statement;
    };
    const stale=queueDaily(db,env,midnight);
    await atInsert;
    assert.equal(outbox.length,0);
    assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE learning_day=? AND subject_id=?").get(day,subject).n,0);
    finishStaleCron=async()=>{release();return stale;};
  }
  if (prewarm) await queuePreparedDaily(db, env, learner, lesson, before);
  else await queueDaily(db, env, midnight);
  const [id] = outbox;
  const consume = (jobId, fetcher, retry=()=>assert.fail('Unexpected retry')) =>
    consumeOpenAi({messages:[{body:{jobId},ack:()=>{},retry}]}, env, ()=>'Prompt thử', fetcher);
  const intent = {id, day};
  const read = () => requestGoalDailyPlan(db, env, learner, subject, new Date(), false);
  const retry = (receipt = intent) => requestGoalDailyPlan(db, env, learner, subject, new Date(), true, receipt);
  const setup = {...prior, id, day, env, outbox, time, consume, intent, read, retry, finishStaleCron};
  if (queuedOnly) return setup;
  let parentCalls = 0;
  let originalWire;
  const controller = new AbortController();
  const clock = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  await consume(id, async (_url,init) => {
    parentCalls++;
    originalWire=goalWireContext(init);
    if (paidFailure) return paidFailure.respond();
    controller.abort(new DOMException('Synthetic timeout', 'TimeoutError'));
    throw controller.signal.reason;
  });
  clock.mock.restore();
  assert.equal(parentCalls, paidFailure?.calls ?? 1);
  const parent = db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(id);
  assert.deepEqual([parent.assignment_protocol, parent.status, parent.error, parent.openai_calls, parent.outcome],
    [1, 'failed', paidFailure?.error ?? 'Goal daily: OpenAI request timed out', parentCalls, null]);
  return {...setup, parent, parentCalls, originalWire};
}

for (const failure of ['request','response','contract_error','save_result','reservation']) {
  test('Goal stage evidence '+failure,async t=>{
    const f=await goalTimeoutFixture(t,{queuedOnly:true});
    const warnings=t.mock.method(console,'warn',()=>{});
    const {goalTimeoutReply}=await import('./fixtures/goal-timeout.mjs');
    const batch=f.db.batch, prepare=f.db.prepare;
    if(failure==='save_result') f.db.batch=async statements=>{
      if(statements.some(s=>s.sql.includes('cost_usd='))) throw Error('private-example');
      return batch(statements);
    };
    if(failure==='reservation') f.db.prepare=sql=>{
      const statement=prepare(sql);
      if(sql.includes('UPDATE ai_jobs SET openai_calls=openai_calls+1')){
        const run=statement.run;
        statement.run=async()=>{await run();throw Error('private-example');};
      }
      return statement;
    };
    let calls=0;
    await f.consume(f.id,async()=>{
      calls++;
      if(failure==='request') throw Error('private-example');
      if(failure==='response') return Response.json({error:{message:'private-example'}},{status:503});
      if(failure==='contract_error') return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:'{}'}]}]});
      return goalTimeoutReply(JSON.parse((await readJob(f.db,f.id)).context_snapshot));
    });
    const job=await readJob(f.db,f.id);
    assert.deepEqual([job.status,job.openai_calls,calls,(await f.read()).retryableTimeout],
      ['failed',1,failure==='reservation'?0:1,undefined]);
    const events=warnings.mock.calls.flatMap(({arguments:[line]})=>
      typeof line==='string' && line.includes('"goal_failure"')?[JSON.parse(line)]:[]);
    assert.deepEqual(events,[{component:'openai-queue',event:'goal_failure',jobId:f.id,leaseCount:1,stage:failure}]);
    const receipts=warnings.mock.calls.flatMap(({arguments:[line]})=>
      typeof line==='string' && line.includes('"goal_terminal_receipt"')?[JSON.parse(line)]:[]);
    assert.deepEqual(receipts,[{component:'openai-queue',event:'goal_terminal_receipt',jobId:f.id,leaseCount:1,stage:failure,
      terminal:failure==='contract_error'?'validation_rejected':'unconfirmed',reservation:'one'}]);
  });
}

test('Goal assigned evidence requires a new primary and a single applied receipt',async t=>{
  const f=await goalTimeoutFixture(t,{queuedOnly:true});
  const {goalTimeoutReply}=await import('./fixtures/goal-timeout.mjs');
  await beginDailyCron(f.db,f.env,f.midnight);
  await f.consume(f.id,async()=>goalTimeoutReply(JSON.parse((await readJob(f.db,f.id)).context_snapshot)));
  await finishDailyCron(f.db,f.midnight,false);
  const [id]=(await f.read()).lessonIds;
  assert.ok(id);
  const journal=async()=>{
    await reconcileDailyCron(f.db,f.midnight);
    return JSON.parse(f.db.sqlite.prepare('SELECT outcome FROM daily_cron_runs WHERE learning_day=?').get(f.day).outcome)
      .subjects.find(row=>row.subjectId===subject).status;
  };
  assert.equal(await journal(),'assigned');
  const results=[];
  for(const [path,value] of [['status','stale'],['lessonIds',[]],['lessonIds',[id,id]],['lessonIds',JSON.stringify([id])],['subjectId','wrong'],['previous',id],['hash','wrong']]){
    f.db.sqlite.exec('SAVEPOINT mismatch');
    if(path==='previous') f.db.sqlite.prepare("UPDATE daily_cron_runs SET snapshot=json_set(snapshot,'$[0].previousPrimaryId',?) WHERE learning_day=?").run(id,f.day);
    else f.db.sqlite.prepare('UPDATE ai_jobs SET outcome=json_set(outcome,?,json(?)) WHERE id=?')
      .run(path==='hash'?'$.goalAssignment.delivery.metadataHash':'$.subjects[0].'+path,JSON.stringify(value),f.id);
    results.push([(await f.read()).status,await journal()]);
    f.db.sqlite.exec('ROLLBACK TO mismatch; RELEASE mismatch');
  }
  assert.deepEqual(results,Array(7).fill(['failed','missing']));
  const saved=await readJob(f.db,f.id);
  const later=new Date(Date.parse(saved.finished_at)+1000).toISOString();
  f.db.sqlite.prepare("UPDATE daily_cron_runs SET captured_at=?,snapshot=json_set(snapshot,'$[0].previousPrimaryId',?) WHERE learning_day=?")
    .run(later,id,f.day);
  assert.deepEqual((await f.read()).lessonIds,[id]);
  assert.equal(await journal(),'assigned');
});

test('Goal pre-send recovery reserves one owner replacement and holds ambiguous failures', async t => {
  const f=await goalTimeoutFixture(t,{queuedOnly:true});
  const migration=readFileSync(new URL('../drizzle/0109_goal_presend_retry.sql',import.meta.url),'utf8');
  f.db.sqlite.exec(migration);
  const proof='Goal daily: verified before provider send';
  const readParent=()=>f.db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(f.id);
  const prepare=f.db.prepare;
  f.db.prepare=sql=>{
    const statement=prepare(sql);
    if(sql.includes('UPDATE ai_jobs SET openai_calls=openai_calls+1'))
      statement.run=async()=>({meta:{changes:0}});
    return statement;
  };
  for(let turn=0;turn<3;turn++)
    await f.consume(f.id,()=>assert.fail('provider called before reservation'),()=>{});
  f.db.prepare=prepare;
  assert.deepEqual([readParent().status,readParent().error,readParent().openai_calls,readParent().assignment_call_serial],
    ['failed',proof,0,0]);
  const overwritten=f.db.sqlite.prepare("UPDATE ai_jobs SET error='Runner báo thất bại' WHERE id=?").run(f.id);
  assert.equal(overwritten.changes,0);
  assert.equal(readParent().error,proof);
  const {requestGoalDailyPlan}=await import('../lib/ai-jobs/request-daily-plan.ts');
  await assert.rejects(requestGoalDailyPlan(f.db,f.env,'unrelated-owner',subject,new Date(),true,f.intent),{status:404});
  f.db.sqlite.exec('SAVEPOINT same_day_already_saved');
  f.db.sqlite.prepare("UPDATE learning_lessons SET assigned_date=? WHERE subject_id=? AND slot='primary'").run(f.day,subject);
  await assert.rejects(f.retry(),{status:409});
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM goal_daily_timeout_parents WHERE id=?').get(f.id).n,0);
  f.db.sqlite.exec('ROLLBACK TO same_day_already_saved; RELEASE same_day_already_saved');
  assert.equal((await f.read()).retryableTimeout,true);
  const before=readParent();
  const [a,b]=await Promise.all([f.retry(),f.retry()]);
  assert.equal(a.id,b.id);
  assert.equal(a.replaces,f.id);
  assert.deepEqual(readParent(),before);
  await queueDaily(f.db,f.env,new Date(),[subject]);
  assert.deepEqual(f.outbox,[f.id,a.id]);
  const {goalTimeoutReply}=await import('./fixtures/goal-timeout.mjs');
  let calls=0;
  await f.consume(a.id,async () => {
    calls++;
    return goalTimeoutReply(JSON.parse((await readJob(f.db,a.id)).context_snapshot));
  });
  assert.equal(calls,1);
  assert.equal((await f.read()).lessonIds.length,1);
  assert.deepEqual(readParent(),before);
});

test('Goal pre-send recovery never relabels a reserved generic failure', async t => {
  const f=await goalTimeoutFixture(t);
  f.db.sqlite.exec(readFileSync(new URL('../drizzle/0109_goal_presend_retry.sql',import.meta.url),'utf8'));
  for(const reason of ['Runner báo thất bại','Goal daily: verified before provider send']) {
    f.db.sqlite.prepare('UPDATE ai_jobs SET error=? WHERE id=?').run(reason,f.id);
    assert.equal((await f.read()).retryUnavailable,true);
    await assert.rejects(f.retry(),{status:409});
    assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM goal_daily_timeout_parents WHERE id=?').get(f.id).n,0);
    await queueDaily(f.db,f.env,new Date(),[subject]);
    assert.deepEqual(f.outbox,[f.id]);
  }
});

test('Goal pre-send recovery preserves the existing zero-call automatic Cron route', async t => {
  const f=await goalTimeoutFixture(t,{queuedOnly:true});
  f.db.sqlite.exec(readFileSync(new URL('../drizzle/0109_goal_presend_retry.sql',import.meta.url),'utf8'));
  const prepare=f.db.prepare;
  f.db.prepare=sql=>{
    const statement=prepare(sql);
    if(sql.includes('UPDATE ai_jobs SET openai_calls=openai_calls+1'))
      statement.run=async()=>({meta:{changes:0}});
    return statement;
  };
  for(let turn=0;turn<3;turn++)
    await f.consume(f.id,()=>assert.fail('provider called before reservation'),()=>{});
  f.db.prepare=prepare;
  assert.equal((await f.read()).retryableTimeout,true);
  await queueDaily(f.db,f.env,new Date(),[subject]);
  assert.equal(f.outbox.length,2);
  const automatic=f.outbox[1];
  assert.match((await readJob(f.db,automatic)).dedupe_key,/:r1$/);
  assert.doesNotMatch((await readJob(f.db,automatic)).dedupe_key,/:goal-timeout:r1$/);
  await assert.rejects(f.retry(),{status:409});
  assert.equal(f.outbox.length,2);
});

test('Goal pre-send recovery proves zero counters in the leased terminal update', async t => {
  const f=await goalTimeoutFixture(t,{queuedOnly:true});
  f.db.sqlite.exec(readFileSync(new URL('../drizzle/0109_goal_presend_retry.sql',import.meta.url),'utf8'));
  const prepare=f.db.prepare;
  f.db.prepare=sql=>{
    const statement=prepare(sql);
    if(sql.includes('UPDATE ai_jobs SET openai_calls=openai_calls+1'))
      statement.run=async()=>({meta:{changes:0}});
    if(sql.includes('UPDATE ai_jobs SET status=?,error=CASE')) {
      const run=statement.run;
      statement.run=async()=>{
        f.db.sqlite.prepare("UPDATE ai_jobs SET openai_calls=1,assignment_call_serial=1 WHERE id=? AND status='leased'").run(f.id);
        return run();
      };
    }
    return statement;
  };
  for(let turn=0;turn<3;turn++)
    await f.consume(f.id,()=>assert.fail('provider called in synthetic reservation race'),()=>{});
  f.db.prepare=prepare;
  const row=await readJob(f.db,f.id);
  assert.deepEqual([row.status,row.openai_calls,row.assignment_call_serial],['failed',1,1]);
  assert.notEqual(row.error,'Goal daily: verified before provider send');
  assert.equal((await f.read()).retryUnavailable,true);
  await assert.rejects(f.retry(),{status:409});
});

test('Goal pre-send recovery does not block the next Berlin day after ambiguous failure', async t => {
  const f=await goalTimeoutFixture(t);
  f.db.sqlite.exec(readFileSync(new URL('../drizzle/0109_goal_presend_retry.sql',import.meta.url),'utf8'));
  f.db.sqlite.prepare("UPDATE ai_jobs SET error='Runner báo thất bại' WHERE id=?").run(f.id);
  assert.equal((await f.read()).retryUnavailable,true);
  const next=new Date(+f.midnight+86_400_000);
  f.time(next);
  await queueDaily(f.db,f.env,next,[subject]);
  const child=f.outbox.at(-1);
  assert.notEqual(child,f.id);
  const {goalTimeoutReply}=await import('./fixtures/goal-timeout.mjs');
  await f.consume(child,async()=>goalTimeoutReply(JSON.parse((await readJob(f.db,child)).context_snapshot)));
  assert.equal((await f.read()).lessonIds.length,1);
  const former=await readJob(f.db,f.id);
  assert.deepEqual([former.status,former.error,former.openai_calls],['failed','Runner báo thất bại',1]);
});

test('native Goal timeout offers its owner a same-Berlin-day explicit retry', async t => {
  const f = await goalTimeoutFixture(t);
  assert.equal((await f.read()).retryableTimeout, true);
});

for (const [elapsed, window] of [[120_000, 300_000], [299_000, 299_500]]) {
  test(`native Goal saves after ${elapsed} ms with a ${window} ms provider budget`, async t => {
    const f = await goalTimeoutFixture(t, {queuedOnly:true});
    const {goalTimeoutReply} = await import('./fixtures/goal-timeout.mjs');
    f.db.sqlite.prepare('UPDATE ai_jobs SET expires_at=? WHERE id=?')
      .run(new Date(+f.midnight + window + 30_000).toISOString(), f.id);
    const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
    let duplicateRetries = 0;
    await f.consume(f.id, async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.deepEqual([body.model, body.reasoning.effort, body.max_output_tokens, body.text.format.type],
        ['gpt-6.2-sol', 'medium', 16_000, 'json_object']);
      await f.consume(f.id, () => assert.fail('Simultaneous delivery reached provider'), () => duplicateRetries++);
      f.time(new Date(+f.midnight + elapsed));
      return goalTimeoutReply(JSON.parse((await readJob(f.db,f.id)).context_snapshot));
    });
    assert.deepEqual(timeout.mock.calls.map(call=>call.arguments[0]), [window]);
    assert.equal(duplicateRetries, 1);
    const saved = await readJob(f.db,f.id);
    assert.deepEqual([saved.status,saved.openai_calls,saved.assignment_call_serial], ['succeeded',1,1]);
    assert.equal((await f.read()).lessonIds.length, 1);
    await f.consume(f.id, () => assert.fail('Saved job redelivered to provider'));
  });
}

test('owner Goal timeout child uses the remaining invocation window', async t => {
  const f = await goalTimeoutFixture(t);
  const child = await f.retry();
  const prepare = f.db.prepare;
  f.db.prepare = sql => {
    if (sql.includes('SELECT j.*') && Date.now() === +f.midnight)
      f.time(new Date(+f.midnight + 750_000));
    return prepare(sql);
  };
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  const {goalTimeoutReply} = await import('./fixtures/goal-timeout.mjs');
  await f.consume(child.id, async () => {
    const reply = goalTimeoutReply(JSON.parse((await readJob(f.db,child.id)).context_snapshot));
    f.time(new Date(+f.midnight + 869_000));
    return reply;
  });
  assert.deepEqual(timeout.mock.calls.map(call=>call.arguments[0]), [120_000]);
  assert.equal((await readJob(f.db,child.id)).openai_calls,1);
  assert.equal((await f.read()).lessonIds.length,1);
});

for (const phase of ['before reservation','in reservation','after reservation']) {
  test(`native Goal refuses a sub-90s window ${phase}`, async t => {
    const f = await goalTimeoutFixture(t, {queuedOnly:true});
    const expires = phase === 'before reservation' ? 119_000 : 150_000;
    f.db.sqlite.prepare('UPDATE ai_jobs SET expires_at=? WHERE id=?')
      .run(new Date(+f.midnight + expires).toISOString(),f.id);
    const prepare = f.db.prepare;
    let tried = 0;
    f.db.prepare = sql => {
      const statement = prepare(sql);
      if (sql.includes('UPDATE ai_jobs SET openai_calls=openai_calls+1')) {
        const run = statement.run;
        statement.run = async () => {
          tried++;
          if (phase === 'in reservation') {
            f.time(new Date(+f.midnight + 31_000));
            // D1 evaluates 'now' at execution. The adapter fixes it at prepare.
            return prepare(sql).bind(...statement.params).run();
          }
          const result = await run();
          if (phase === 'after reservation') f.time(new Date(+f.midnight + 31_000));
          return result;
        };
      }
      return statement;
    };
    await f.consume(f.id, () => assert.fail('Insufficient time reached provider'), () => {});
    const after = await readJob(f.db,f.id);
    assert.equal(tried, phase === 'before reservation' ? 0 : 1);
    assert.equal(after.openai_calls, phase === 'after reservation' ? 1 : 0);
    assert.equal((await f.read()).retryableTimeout, undefined);
  });
}

for (const phase of ['early timeout','stalled body']) {
  test('native Goal holds ' + phase + ' without retry', {timeout: 5000}, async t => {
    const f = await goalTimeoutFixture(t, {queuedOnly:true});
    const clock = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => clock.signal);
    await f.consume(f.id, async () => {
      if (phase === 'early timeout') throw new DOMException('Unrelated timeout', 'TimeoutError');
      return {ok:true, json:() => new Promise(() => {
        clock.abort(new DOMException('Synthetic body deadline', 'TimeoutError'));
      })};
    });
    const row = await readJob(f.db,f.id);
    assert.deepEqual([row.status,row.openai_calls,row.error], ['failed',1,
      phase === 'early timeout' ? 'OpenAI request transport failed' : 'OpenAI response body timed out']);
    assert.equal((await f.read()).retryableTimeout, undefined);
    assert.equal(await f.retry().catch(error => error.status), 409);
    assert.equal((await queueDaily(f.db,f.env,f.midnight)).subjects, 0);
    assert.deepEqual(f.outbox,[f.id]);
  });
}

for (const late of [true, false]) {
  test('native Goal holds ' + (late ? 'late 200 headers' : 'unrelated abort') + ' without owner retry', async t => {
    const f = await goalTimeoutFixture(t, {queuedOnly:true});
    await f.consume(f.id, async () => {
      if (!late) throw new DOMException('Synthetic cancellation', 'AbortError');
      f.time(new Date(+f.midnight + 300_000));
      return new Response('{}');
    });
    const row = await readJob(f.db, f.id);
    assert.deepEqual([row.status,row.openai_calls,row.error], ['failed',1,
      late ? 'OpenAI response headers arrived late' : 'OpenAI request transport failed']);
    assert.equal((await f.read()).retryableTimeout, undefined);
    assert.equal(await f.retry().catch(error => error.status), 409);
    assert.equal((await queueDaily(f.db,f.env,f.midnight)).subjects, 0);
    assert.deepEqual(f.outbox,[f.id]);
  });
}

for (const [name, error, diagnostic] of [
  ['timeout','TimeoutError','OpenAI response body timed out'],
  ['transport','TypeError','OpenAI response body transport failed'],
]) {
  test(`native Goal holds an uncertain response body ${name}`, async t => {
    const f = await goalTimeoutFixture(t, {queuedOnly:true});
    await f.consume(f.id, async () => ({ok:true, json:async () => {
      throw new DOMException('Synthetic private body',error);
    }}));
    const after = await readJob(f.db,f.id);
    assert.deepEqual([after.status,after.openai_calls,after.error], ['failed',1,diagnostic]);
    assert.equal((await f.read()).retryableTimeout,undefined);
    assert.equal((await queueDaily(f.db,f.env,f.midnight)).subjects,0);
    await f.consume(f.id, () => assert.fail('Uncertain body redelivered to provider'));
  });
}

test('native Goal redelivery settles an expired spent parent lease without another provider call', async t => {
  const f = await goalTimeoutFixture(t, {queuedOnly:true});
  const prepare = f.db.prepare;
  f.db.prepare = sql => {
    const statement = prepare(sql);
    if (sql.includes('UPDATE ai_jobs SET openai_calls=openai_calls+1')) {
      const run = statement.run;
      statement.run = async () => {
        await run();
        // Simulate a terminated delivery after its atomic reservation.
        f.db.sqlite.prepare('UPDATE ai_jobs SET lease_expires_at=? WHERE id=?')
          .run(new Date(+f.midnight + 1000).toISOString(), f.id);
        f.time(new Date(+f.midnight + 2000));
        throw new Error('Synthetic interrupted reservation');
      };
    }
    if (sql.includes('SELECT j.*') && Date.now() > +f.midnight) {
      statement.first = async () => { throw new Error('Synthetic unavailable readback'); };
    }
    return statement;
  };
  await f.consume(f.id, () => assert.fail('Lost reservation reached provider'), () => {});
  f.db.prepare = prepare;
  assert.equal((await readJob(f.db,f.id)).status, 'leased');
  await f.consume(f.id, () => assert.fail('Expired spent parent reached provider'));
  const after = await readJob(f.db,f.id);
  assert.deepEqual([after.status,after.openai_calls,after.assignment_call_serial], ['failed',1,1]);
  assert.equal((await f.read()).retryableTimeout,undefined);
});

test('Goal backup restores the existing held unmarked retry with 0107 retained', async t=>{
  const f=await goalTimeoutFixture(t);
  const {createBackup}=await import('../lib/backup-store.ts');
  const {buildRestoreSql}=await import('../lib/backup-contract.mjs');
  const heldId='job_held_unmarked_synthetic';
  const insert=f.db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,ref_id,
    learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,adaptive,assignment_protocol)
    SELECT ?1,kind,purpose,trigger,learner_id,subject_id,ref_id,learning_day,priority,?2,dedupe_key||':r1',
      created_at,updated_at,expires_at,adaptive,assignment_protocol FROM ai_jobs WHERE id=?3`);
  assert.equal(insert.run(heldId,'queued',f.parent.id).changes,0);
  assert.equal(insert.run(heldId,'cancelled',f.parent.id).changes,1);
  f.db.sqlite.prepare("UPDATE ai_jobs SET status='queued' WHERE id=?").run(heldId);
  const original=await readJob(f.db,heldId);
  const snapshot=await createBackup(f.db,learner,f.midnight);
  const restored=memoryDb({through:'0107'});
  t.after(()=>restored.sqlite.close());
  for(const user of f.db.sqlite.prepare('SELECT * FROM user').all()){
    const keys=Object.keys(user);
    restored.sqlite.prepare(`INSERT INTO user(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...Object.values(user));
  }
  restored.sqlite.exec(buildRestoreSql(snapshot));
  assert.deepEqual(await readJob(restored,heldId),original);
  assert.deepEqual(await readJob(restored,f.parent.id),await readJob(f.db,f.parent.id));
  assert.equal(restored.sqlite.prepare(`UPDATE ai_jobs SET status='leased',lease_client_id='openai-staging'
    WHERE id=?`).run(heldId).changes,0);
  assert.equal(restored.sqlite.prepare('SELECT count(*) n FROM ai_apply_guards WHERE token LIKE ?').get('restore:held-goal:%').n,0);
});

for (const prewarm of [false,true]) test('Goal owner recovery saves a verified one-step primary and survives duplicate deliveries ('+(prewarm?'prewarm':'stale empty-slot Cron')+')',async t=>{
  const {goalTimeoutReply} = await import('./fixtures/goal-timeout.mjs');
  const f = await goalTimeoutFixture(t,{prewarm,staleInitial:!prewarm});
  if (prewarm) {
    assert.equal(f.parent.ref_id,f.lesson);
    assert.equal((await f.read())?.retryableTimeout,undefined);
    assert.equal(await f.retry().catch(e=>e.status),409);
    assert.equal((await queuePreparedDaily(f.db,f.env,learner,f.lesson,f.before)).id,f.parent.id);
    f.time(f.midnight);
    // A later whole-lesson record must not displace the qualifying earliest submission.
    f.db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,graded_at)
      VALUES('subm_synthetic_later',?,?,'whole-lesson','synthetic-later','synthetic-later','graded',?,?)`)
      .run(learner,f.lesson,f.midnight.toISOString(),f.midnight.toISOString());
  }
  const sibling='sub_00000000000000000001';
  f.db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,status,template,goal,created_by,created_at,updated_at,legacy_track)
    VALUES(?,?,'Sổ đối chứng','active','skill','Đối chứng',?,'t','t','AI')`).run(sibling,learner,learner);
  f.db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,slot,draft,draft_revision)
    VALUES('les_00000000000000000001',?,?,?,'2026-11-19','t','3','primary','{"i1":{"answer":"Nháp tổng hợp"}}',1)`)
    .run(learner,sibling,JSON.stringify(fixture));
  const state = () => Object.fromEntries(['learning_lessons','submissions','attempts','grades','error_patterns'].map(table=>
    [table,f.db.sqlite.prepare("SELECT * FROM "+table+(table==='learning_lessons'?" WHERE assigned_date<'2026-11-20'":"")).all()]));
  const before = state();
  await beginDailyCron(f.db,f.env,f.midnight);
  const [a,b] = await Promise.all([f.retry(),f.retry(),queueDaily(f.db,f.env,f.midnight),
    recoverFailedPreparedDaily(f.db,f.env,f.midnight)]);
  assert.deepEqual(a,b);
  assert.equal(a.replaces,f.parent.id);
  assert.deepEqual(f.outbox,[f.parent.id,a.id]);
  if (f.finishStaleCron) {
    assert.equal((await readJob(f.db,a.id)).status,'queued');
    assert.deepEqual(await f.finishStaleCron(),{subjects:1,failed:0});
    assert.equal((await readJob(f.db,a.id)).status,'queued');
    assert.deepEqual(f.outbox,[f.parent.id,a.id]);
  }
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND learning_day=? AND purpose='daily'")
    .get(subject,f.day).n,2);
  assert.deepEqual(await leaseJobs(f.db,{...client,id:'openai-staging'},{
    ...input,jobId:a.id,capabilities:['adaptive-plan','lesson-v3','goal-assignment-v1'],
  },'test',f.midnight),[]);
  let calls=0;
  await f.consume(f.parent.id,async()=>assert.fail('Terminal parent may not reach transport'));
  await f.consume(a.id,async(_url,init)=>{
    calls++;
    const active = await readJob(f.db,a.id);
    const context = JSON.parse(active.context_snapshot);
    assert.equal(context.goalAssignment.protocol,1);
    assert.ok(context.subjects[0].errorPatterns.some(error=>error.label==='Sai tổng đối chiếu'));
    assert.ok(context.subjects[0].recentLessons.some(lesson=>lesson.items.some(item=>item.result &&
      item.errorLabels.includes('Sai tổng đối chiếu'))));
    const wire=goalWireContext(init);
    assert.deepEqual(wire.subjects[0].recentLessons,f.originalWire.subjects[0].recentLessons);
    assert.deepEqual(wire.subjects[0].errorPatterns,f.originalWire.subjects[0].errorPatterns);
    assert.ok(context.goalAssignment.priorEvidence);
    if (prewarm) assert.equal(JSON.parse(context.goalAssignment.priorEvidence)[2],'subm_synthetic_later');
    return goalTimeoutReply(context);
  });
  await f.consume(a.id,async()=>assert.fail('Finished recovery may not reach transport again'));
  const child=await readJob(f.db,a.id);
  assert.equal(child.status,'succeeded',JSON.stringify({error:child.error,outcome:child.outcome}));
  assert.deepEqual([calls,child.openai_calls,child.assignment_call_serial],[1,1,1]);
  assert.equal(f.parentCalls+calls,2);
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE subject_id=? AND assigned_date=? AND slot='primary'")
    .get(subject,f.day).n,1);
  assert.equal(child.expires_at,f.parent.expires_at);
  const receipt=await f.read();
  const outcome=JSON.parse(child.outcome);
  const id=outcome.goalAssignment.delivery.lessonId;
  assert.deepEqual(receipt.lessonIds,[id]);
  assert.deepEqual(outcome.subjects[0].lessonIds,[id]);
  const goal = f.db.sqlite.prepare('SELECT * FROM goal_assignments WHERE job_id=? AND lesson_id=?').get(a.id,id);
  assert.ok(goal);
  assert.equal(JSON.parse(goal.metadata).steps.length,1);
  assert.equal(goal.metadata_hash,outcome.goalAssignment.delivery.metadataHash);
  const result=f.db.sqlite.prepare("SELECT payload FROM learning_lessons WHERE id=? AND user_id=? AND subject_id=? AND assigned_date=? AND slot='primary' AND origin_job_id=?")
    .get(id,learner,subject,f.day,a.id);
  const payload=JSON.parse(result.payload);
  assert.equal(payload.sheet.rules.length,1);
  assert.equal(payload.sheet.mistakes.length,1);
  assert.deepEqual(state(),before);
  assert.deepEqual(f.db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(f.parent.id),f.parent);
  await finishDailyCron(f.db,f.midnight,false);
  await reconcileDailyCron(f.db,f.midnight);
  assert.equal(JSON.parse(f.db.sqlite.prepare("SELECT outcome FROM daily_cron_runs WHERE learning_day=?").get(f.day).outcome)
    .subjects.find(row=>row.subjectId===subject).lessonId,id);
  assert.equal(JSON.parse(f.db.sqlite.prepare("SELECT outcome FROM daily_cron_runs WHERE learning_day=?").get(f.day).outcome)
    .subjects.find(row=>row.subjectId===sibling).status,'unchanged');
});


test('Goal daily retains scheduled replacement for a definitive incomplete response',async t=>{
  const f=await goalTimeoutFixture(t,{paidFailure:paidGoalFailures.incomplete});
  assert.equal((await f.read()).retryableTimeout,undefined);
  assert.deepEqual(await queueDaily(f.db,f.env,f.midnight),{subjects:1,failed:0});
  assert.equal(f.outbox.length,2);
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  let replacementCalls=0;
  await f.consume(f.outbox[1],async()=>{replacementCalls++;return malformedGoalResponse();});
  const replacement=await readJob(f.db,f.outbox[1]);
  assert.deepEqual([replacement.assignment_protocol,replacement.ref_id,replacement.status,
    replacement.openai_calls,replacement.assignment_call_serial,replacementCalls],[1,null,'failed',2,2,2]);
  assert.equal(replacement.dedupe_key,f.parent.dedupe_key+':r1');
  assert.deepEqual(timeout.mock.calls.map(call=>call.arguments[0]),[90_000,90_000]);
  assert.deepEqual(await queueDaily(f.db,f.env,f.midnight),{subjects:0,failed:0});
  assert.equal(f.outbox.length,2);
});

for (const mode of ['generic','transport','invalid']) test('Goal daily holds failed paid '+mode,async t=>{
  const f=await goalTimeoutFixture(t,{paidFailure:paidGoalFailures[mode]});
  assert.equal((await f.read()).retryableTimeout,undefined);
  assert.equal(await f.retry().catch(error=>error.status),409);
  assert.deepEqual(await queueDaily(f.db,f.env,f.midnight),{subjects:0,failed:0});
  assert.deepEqual(f.outbox,[f.parent.id]);
});

test('Goal timeout survives stale scheduler selection and a lost committed INSERT response',async t=>{
  const f=await goalTimeoutFixture(t);
  const {id,dedupe_key:dedupeKey}=f.parent;
  assert.equal((await enqueue(f.db,f.env,{learnerId:learner,subjectId:subject,kind:'plan',purpose:'daily',
    scheduledDaily:{id,dedupeKey}},f.midnight)).id,null);
  assert.equal((await queueDaily(f.db,f.env,f.midnight)).subjects,0);
  const prepare=f.db.prepare;
  let lost=0;
  f.db.prepare=sql=>{
    const statement=prepare(sql);
    if (sql.includes('INSERT OR IGNORE INTO ai_jobs') && sql.includes('timeout_parent')) {
      const run=statement.run;
      statement.run=async()=>{
        await run();
        lost++;
        throw new Error('Synthetic loss of committed D1 response');
      };
    }
    return statement;
  };
  const child=await f.retry();
  assert.equal(child.replaces,id);
  assert.equal(lost,1);
  assert.deepEqual(await f.read(),child);
  assert.deepEqual(await f.retry(),child);
  assert.deepEqual(f.outbox,[id]);
});

for (const mode of ['invalid','timeout','lost reservation','lost apply','uncertain unsaved result','stale parent','late day',
  'writer off','writer off at apply','AI off','submission moves at reservation','source hold at claim'])
  test('Goal recovery remains bounded with '+mode,async t=>{
    const f=await goalTimeoutFixture(t);
    const {goalTimeoutReply}=await import('./fixtures/goal-timeout.mjs');
    const child=await f.retry();
    const prepare=f.db.prepare;
    const batch=f.db.batch;
    let saves=0;
    if (mode==='stale parent') f.db.sqlite.prepare("UPDATE ai_jobs SET outcome='{}' WHERE id=?").run(f.parent.id);
    if (mode==='writer off') delete f.env.GOAL_ASSIGNMENT_DAILY_FROM_DAY;
    if (mode==='late day') f.time(new Date(+f.midnight+86_400_000));
    if (mode==='lost reservation' || mode==='submission moves at reservation') f.db.prepare=sql=>{
      const statement=prepare(sql);
      if (sql.includes('UPDATE ai_jobs SET openai_calls=openai_calls+1')) {
        const run=statement.run;
        statement.run=async()=>{
          if (mode==='submission moves at reservation') {
            f.db.sqlite.prepare('UPDATE submissions SET created_at=? WHERE lesson_id=?').run(f.midnight.toISOString(),f.lesson);
            return run();
          }
          await run();
          throw new Error('Synthetic lost reservation response');
        };
      }
      return statement;
    };
    if (['lost apply','uncertain unsaved result','source hold at claim'].includes(mode)) f.db.batch=async statements=>{
      const save=statements.some(statement=>statement.sql.includes('cost_usd='));
      if (save) saves++;
      if (save && mode==='uncertain unsaved result') throw new Error('Synthetic loss before applying result');
      if (save && mode==='source hold at claim')
        f.db.sqlite.prepare('UPDATE subjects SET source_scope_review_pending=1 WHERE id=?').run(subject);
      const committed=await batch(statements);
      if (save && mode==='lost apply') throw new Error('Synthetic lost result after commit');
      return committed;
    };
    let calls=0;
    await f.consume(child.id,async()=>{
      calls++;
      if (mode==='invalid') return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:'{}'}]}]});
      if (mode==='timeout') throw new DOMException('Synthetic timeout','TimeoutError');
      if (mode==='AI off') f.env.OPENAI_ENABLED='false';
      if (mode==='writer off at apply') delete f.env.GOAL_ASSIGNMENT_DAILY_FROM_DAY;
      return goalTimeoutReply(JSON.parse((await readJob(f.db,child.id)).context_snapshot));
    });
    await f.consume(child.id,async()=>assert.fail('Spent or ineligible child attempted another call'));
    const terminal=await readJob(f.db,child.id);
    const expected=['stale parent','late day','writer off','lost reservation','submission moves at reservation'].includes(mode) ? 0 : 1;
    assert.equal(calls,expected);
    assert.equal(terminal.openai_calls,mode==='lost reservation' ? 1 : expected);
    assert.equal(terminal.assignment_call_serial,terminal.openai_calls);
    if (mode==='lost apply' || mode==='uncertain unsaved result') assert.equal(saves,1);
    assert.equal(terminal.status,mode==='lost apply' ? 'succeeded' : mode==='late day' ? 'expired' : 'failed');
    assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(child.id).n,
      mode==='lost apply' ? 1 : 0);
    assert.deepEqual(f.outbox,[f.parent.id,child.id]);
  });

test('Goal retry retains a committed receipt if dispatch acknowledgement is lost',async t=>{
  const f=await goalTimeoutFixture(t);
  const send=f.env.AI_QUEUE.send;
  f.env.AI_QUEUE.send=async message=>{await send(message);throw new Error('Synthetic lost send acknowledgement');};
  const child=await f.retry();
  assert.deepEqual(await f.read(),child);
  assert.deepEqual(await f.retry(),child);
  assert.deepEqual(f.outbox,[f.parent.id,child.id]);
});

test('Goal timeout with two reservations offers no retry and stale day cannot create fresh work',async t=>{
  const f=await goalTimeoutFixture(t);
  // Historical parents could spend two calls before their final timeout.
  f.db.sqlite.prepare("UPDATE ai_jobs SET status='leased' WHERE id=?").run(f.id);
  assert.equal(f.db.sqlite.prepare('UPDATE ai_jobs SET openai_calls=2,assignment_call_serial=2 WHERE id=?').run(f.id).changes,1);
  f.db.sqlite.prepare("UPDATE ai_jobs SET status='failed' WHERE id=?").run(f.id);
  assert.equal((await f.read()).retryableTimeout,undefined);
  assert.equal(await f.retry().catch(error=>error.status),409);
  assert.equal((await queueDaily(f.db,f.env,f.midnight)).subjects,0);
  f.time(new Date(+f.midnight+86_400_000));
  assert.equal(await f.retry().catch(error=>error.status),409);
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE purpose='daily' AND learning_day>=?").get(f.day).n,1);
  assert.deepEqual(f.outbox,[f.parent.id]);
});

test('Goal timeout marks the failure before a concurrent Cron can see it',async t=>{
  const f=await goalTimeoutFixture(t);
  const next=new Date(+f.midnight+86_400_000);
  f.time(next);
  let atFailure=0;
  const prepare=f.db.prepare;
  f.db.prepare=sql=>{
    const statement=prepare(sql);
    if (sql.includes('UPDATE ai_jobs SET status=?,error=') && sql.includes('lease_token_sha256=NULL')) {
      const run=statement.run;
      statement.run=async()=>{
        const result=await run();
        atFailure++;
        const failed=f.db.sqlite.prepare("SELECT error FROM ai_jobs WHERE learning_day='2026-11-21'").get();
        assert.equal(failed.error,'Goal daily: OpenAI request timed out');
        assert.equal((await queueDaily(f.db,f.env,next)).subjects,0);
        return result;
      };
    }
    return statement;
  };
  await queueDaily(f.db,f.env,next);
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  await f.consume(f.outbox.at(-1),async()=>{
    deadline.abort(new DOMException('Synthetic timeout','TimeoutError'));
    throw deadline.signal.reason;
  });
  assert.equal(atFailure,1);
  assert.equal(f.outbox.length,2);
});

for (const diagnostic of ['Runner báo thất bại','OpenAI request transport failed','OpenAI request timed out',
  'Goal daily: OpenAI request timed out']) {
  test('D1 refuses an old unmarked Goal insert after '+diagnostic,async t=>{
    const f=await goalTimeoutFixture(t);
    const generic='job_00000000000000000002';
    f.db.sqlite.prepare('UPDATE ai_jobs SET error=? WHERE id=?').run(diagnostic,f.parent.id);
    const inserted=f.db.sqlite.prepare(`INSERT OR IGNORE INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,
      learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,adaptive,assignment_protocol)
      VALUES(?,'plan','daily','scheduled',?,?,?,40,'queued',?,?,?,?,1,1)`)
      .run(generic,learner,subject,f.day,f.parent.dedupe_key+':r1',f.parent.updated_at,f.parent.updated_at,f.parent.expires_at);
    assert.equal(inserted.changes,0);
    assert.equal(await readJob(f.db,generic),null);
    if (diagnostic!=='Goal daily: OpenAI request timed out') {
      assert.equal((await f.read()).retryableTimeout,undefined);
      assert.equal(await f.retry().catch(error=>error.status),409);
    }
    assert.deepEqual(await queueDaily(f.db,f.env,f.midnight),{subjects:0,failed:0});
    assert.deepEqual(f.outbox,[f.parent.id]);
  });
}

for (const mode of ['non-timeout','foreign engine','preparation','delivery draft','source hold','changed revision',
  'pending assessment','unrelated parent receipt'])
  test('Goal owner admission rejects '+mode,async t=>{
    const f=await goalTimeoutFixture(t);
    if (mode==='non-timeout') f.db.sqlite.prepare("UPDATE ai_jobs SET error='OpenAI HTTP 500' WHERE id=?").run(f.parent.id);
    if (mode==='foreign engine') f.db.sqlite.prepare("UPDATE ai_jobs SET lease_client_id='synthetic-runner' WHERE id=?").run(f.parent.id);
    if (mode==='preparation') f.db.sqlite.prepare(`INSERT INTO prepared_daily_plans(job_id,result,result_hash,created_at)
      VALUES(?,'{"goalAssignment":{"protocol":1}}',?,?)`).run(f.parent.id,'0'.repeat(64),f.midnight.toISOString());
    if (mode==='delivery draft') f.db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,
      updated,package_version,slot,draft,draft_revision,origin_job_id) VALUES('les_00000000000000000002',?,?,? ,?,'t','3',
      'primary','{"i1":{"answer":"Nháp tổng hợp"}}',1,?)`).run(learner,subject,JSON.stringify(fixture),f.day,f.parent.id);
    if (mode==='source hold') f.db.sqlite.prepare("UPDATE subjects SET source_scope_review_pending=1 WHERE id=?").run(subject);
    if (mode==='changed revision') f.db.sqlite.prepare("UPDATE subjects SET revision=revision+1 WHERE id=?").run(subject);
    if (mode==='pending assessment') {
      f.db.sqlite.prepare("UPDATE assessment_work SET phase='handoff',reason=NULL,due_at=unixepoch(?),handoff_deadline=unixepoch(?) WHERE lesson_id=?")
        .run(f.midnight.toISOString(),new Date(+f.midnight+300_000).toISOString(),f.lesson);
    }
    if (mode!=='unrelated parent receipt') assert.equal((await f.read()).retryableTimeout,undefined);
    const receipt=mode==='unrelated parent receipt' ? {...f.intent,id:'job_00000000000000000003'} : f.intent;
    assert.equal(await f.retry(receipt).catch(error=>error.status),409);
    assert.deepEqual(f.outbox,[f.parent.id]);
  });

test('Goal queued diagnostic excludes a job returned to the queue', async t=>{
  const f=await goalTimeoutFixture(t,{queuedOnly:true});
  const warnings=t.mock.method(console,'warn',()=>{});
  f.db.sqlite.prepare('UPDATE ai_jobs SET expires_at=? WHERE id=?')
    .run(new Date(+f.midnight+119_000).toISOString(),f.id);
  let calls=0;
  await f.consume(f.id,()=>{calls++;throw Error('unexpected');},()=>{});
  const row=await readJob(f.db,f.id);
  assert.deepEqual([row.status,row.openai_calls,calls],['queued',0,0]);
  assert.deepEqual([row.lease_count,row.error,row.finished_at],[1,'Runner báo thất bại',null]);
  assert.equal(warnings.mock.calls.some(c=>String(c.arguments[0]).includes('"goal_failure"')),false);
});

test('Goal receipt types require an item list and an explicit reference list',async t=>{
  const f=await goalTimeoutFixture(t,{queuedOnly:true});
  const {goalTimeoutReply}=await import('./fixtures/goal-timeout.mjs');
  await beginDailyCron(f.db,f.env,f.midnight);
  await f.consume(f.id,async()=>goalTimeoutReply(JSON.parse((await readJob(f.db,f.id)).context_snapshot)));
  await finishDailyCron(f.db,f.midnight,false);
  const original=JSON.parse((await readJob(f.db,f.id)).outcome);
  const observed=[];
  for(const key of ['itemIds','audioRefs','missing']){
    const copy=structuredClone(original);
    const delivery=copy.goalAssignment.delivery;
    if(key==='missing') delete delivery.audioRefs;
    else delivery[key]=JSON.stringify(delivery[key]);
    f.db.sqlite.prepare('UPDATE ai_jobs SET outcome=? WHERE id=?').run(JSON.stringify(copy),f.id);
    await reconcileDailyCron(f.db,f.midnight);
    const journal=JSON.parse(f.db.sqlite.prepare('SELECT outcome FROM daily_cron_runs WHERE learning_day=?').get(f.day).outcome);
    observed.push([(await f.read()).status,journal.subjects.find(row=>row.subjectId===subject).status]);
  }
  assert.deepEqual(observed,Array(3).fill(['failed','missing']));
});
