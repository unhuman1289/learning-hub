import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { tsImport } from 'tsx/esm/api';
import { memoryDb } from './d1-adapter.mjs';
import { recoverAssessmentHandoff } from '../lib/ai-jobs/assessment-recovery.ts';
import { assessmentKey } from '../lib/ai-jobs/assessment-status.ts';
import { insertLessonV2 } from '../lib/lesson-v2/store.ts';

const { Feedback } = await tsImport('../app/hub/lesson-v2/feedback.tsx', import.meta.url);
const { waitingForFeedback } = await tsImport('../app/hub/lesson/use-session.ts', import.meta.url);

const submission = job_status => ({
  id: 'submission-fixture', status: 'grading', job_status,
  attempts: [{
    id: 'attempt-fixture', item_id: 'i1', answer: 'Meine Antwort.', status: 'pending', result: null,
    score: null, feedback: null, correction: null, attempt_no: 1, support: 'none',
  }],
});

for (const status of [null, undefined, 'failed', 'expired', 'cancelled', 'succeeded']) {
  test(`saved answer with job status ${status} shows that grading is unavailable`, () => {
    const saved = submission(status);
    for (const earlier of [false, true]) {
      const markup = renderToStaticMarkup(createElement(Feedback, { submission: saved, earlier }));
      assert.match(markup, /Bài đã lưu · Chấm chưa hoàn tất/);
      assert.doesNotMatch(markup, /Đang chấm…|Chờ chấm/);
    }
    assert.equal(waitingForFeedback(saved), false);
  });
}

test('queued and leased assessments and separate dispute rechecks still wait for feedback', () => {
  for (const status of ['queued', 'leased']) {
    const saved = submission(status);
    assert.equal(waitingForFeedback(saved), true);
    assert.match(renderToStaticMarkup(createElement(Feedback, { submission: saved })), /Đang chấm…/);
  }
  const disputed = submission(null);
  Object.assign(disputed.attempts[0], { result: 'incorrect', dispute: { status: 'rechecking' } });
  assert.equal(waitingForFeedback(disputed), true);
});

test('submission and reader routes expose a saved answer even when no assessment job can be created', async t => {
  const expiry = Date.parse('2026-10-14T12:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: expiry - 1 });
  const db = memoryDb();
  db.setSqlClock(new Date());
  const learner = 'grading-fixture';
  const subject = 'sub_aaaaaaaaaaaaaaaaaaaa';
  const bindings = Symbol.for('reader-grading-fixture');
  globalThis[bindings] = { env: { DB: db, OPENAI_ENABLED: '0' }, getHubUser: async () => ({ id: learner }) };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const fixture = 'globalThis[Symbol.for("reader-grading-fixture")]';
      if (specifier === 'cloudflare:workers')
        return { url: 'data:text/javascript,export const env=' + fixture + '.env', shortCircuit: true };
      if (specifier.endsWith('/lib/auth/session'))
        return { url: 'data:text/javascript,export const getHubUser=' + fixture + '.getHubUser', shortCircuit: true };
      return next(/^\.{1,2}\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier) ? specifier + '.ts' : specifier, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis[bindings];
    db.sqlite.close();
  });
  db.sqlite.prepare("INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES(?,?,'Deutsch','skill','active',?,'t','t')").run(subject, learner, learner);
  db.sqlite.exec("CREATE TRIGGER fail_queue BEFORE INSERT ON ai_jobs BEGIN SELECT RAISE(ABORT, 'fixture queue failure'); END");
  const lesson = JSON.parse(readFileSync(new URL('../fixtures/contracts/lesson-v2/deutsch-modalverb.json', import.meta.url)));
  const id = await insertLessonV2(db, { learnerId: learner, subjectId: subject, day: '2026-10-14', lesson });
  const [reader, submissions, feedback] = await Promise.all([
    import('../app/api/lessons/[id]/route.ts'),
    import('../app/api/lessons/[id]/submissions/route.ts'),
    import('../app/api/lessons/[id]/feedback/route.ts'),
  ]);
  const params = { params: Promise.resolve({ id }) };
  const origin = 'http://learning-hub.test';
  const url = origin + '/api/lessons/' + id;
  const answer = 'Meine Antwort.';
  const response = await submissions.POST(new Request(url + '/submissions', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      clientSubmissionId: '00000000-0000-4000-8000-000000000001', draftRevision: 0,
      answers: { i5: { answer } },
    }),
  }), params);
  assert.equal(response.status, 200);
  const posted = await response.json();
  assert.equal(posted.aiPending, false);
  assert.equal(posted.assessmentState, 'handoff');
  await recoverAssessmentHandoff(db, {
    OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'synthetic', AI_QUEUE: { send() { throw new Error('unexpected dispatch'); } },
  });
  assert.equal(db.sqlite.prepare("SELECT phase FROM assessment_work WHERE submission_id=?").get(posted.submission.id).phase, 'handoff');
  const read = await reader.GET(new Request(url + '?view=reader'), params);
  assert.equal(read.status, 200);
  const reopened = (await read.json()).submissions[0];
  for (const saved of [posted.submission, reopened]) {
    assert.equal(saved.id, posted.submission.id);
    assert.equal(saved.job_status, null);
    assert.equal(saved.attempts[0].answer, answer);
    assert.equal(saved.attempts[0].result, null);
    assert.equal(waitingForFeedback(saved), true);
    assert.match(renderToStaticMarkup(createElement(Feedback, { submission: saved })), /Đã lưu · Chờ xếp lượt chấm/);
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM submissions').get().n, 1);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM ai_jobs').get().n, 0);

  const watch = await feedback.GET(new Request(url + '/feedback?watch=' + reopened.attempts[0].id), params);
  assert.equal(watch.status, 200);
  assert.deepEqual(await watch.json(), { changed: false, states: { [reopened.attempts[0].id]: 'handoff' } });

  const retry = await submissions.POST(new Request(url + '/submissions', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      clientSubmissionId: '00000000-0000-4000-8000-000000000002', draftRevision: posted.draftRevision,
      answers: { i5: { answer: 'Meine überarbeitete Antwort.' } },
    }),
  }), params);
  assert.equal(retry.status, 409, 'an earlier pending attempt without a job still requires A2 recovery');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM submissions').get().n, 1);

  await t.test('queued assessment reaches expiry in all GET views without writes', async () => {
    const stamp = new Date().toISOString();
    const clientId = '00000000-0000-4000-8000-000000000001';
    db.sqlite.exec('DROP TRIGGER fail_queue');
    db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,ref_id,learning_day,priority,
      status,dedupe_key,created_at,updated_at,expires_at) VALUES('job_fixture','assess','submission','on_demand',
      ?,?,?,'2026-10-14',80,'queued',?,?,?,?)`).run(learner, subject, reopened.id, assessmentKey(learner, reopened.id), stamp, stamp, new Date(expiry).toISOString());
    db.sqlite.prepare("UPDATE submissions SET ai_job_id='job_fixture' WHERE id=?").run(reopened.id);
    const changes = () => db.sqlite.prepare('SELECT total_changes() AS n').get().n;
    const before = changes();
    for (const [now, jobStatus, changed] of [[expiry - 1, 'queued', false], [expiry, 'expired', true], [expiry + 1, 'expired', true]]) {
      t.mock.timers.setTime(now);
      db.setSqlClock(new Date(now));
      const readJson = async (handler, suffix) => {
        const response = await handler.GET(new Request(url + suffix), params);
        assert.equal(response.status, 200);
        return response.json();
      };
      const { submissions: [view] } = await readJson(reader, '?view=reader');
      const { submissions: [refreshed] } = await readJson(feedback, '/feedback');
      const { lesson: { lastSubmission } } = await readJson(reader, '');
      const { submission: reconciled } = await readJson(submissions, '/submissions?clientSubmissionId=' + clientId);
      for (const saved of [view, refreshed, lastSubmission, reconciled]) {
        assert.equal(saved.job_status, jobStatus);
        assert.equal(waitingForFeedback(saved), !changed);
      }
      if (changed) assert.match(renderToStaticMarkup(createElement(Feedback, { submission: view })), /Bài đã lưu · Chấm chưa hoàn tất/);
      assert.deepEqual(await readJson(feedback, '/feedback?watch=' + reopened.attempts[0].id), { changed, states: { [reopened.attempts[0].id]: changed ? 'incomplete' : 'grading' } });
    }
    assert.equal(changes(), before);
    assert.equal(db.sqlite.prepare("SELECT status FROM ai_jobs WHERE id='job_fixture'").get().status, 'queued');
  });
});
