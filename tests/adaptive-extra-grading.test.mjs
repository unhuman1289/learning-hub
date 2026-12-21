import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { consumeOpenAi, redispatchOpenAi } from '../build/openai-queue.ts';
import { solReceipt } from './fixtures/sol-receipt.mjs';
import { memoryDb } from './d1-adapter.mjs';
import { createProfile } from '../lib/profiles.ts';
import { signValue } from '../lib/household.ts';
import { insertLessonV2 } from '../lib/lesson-v2/store.ts';

const subject = 'sub_aaaaaaaaaaaaaaaaaaaa';
const modal = 'sk_aaaaaaaaaaaaaaaaaaaa';
const dative = 'sk_bbbbbbbbbbbbbbbbbbbb';
const label = 'Chia động từ chính sau Modalverb';
const feedback = 'Sau động từ khuyết thiếu, dùng dạng nguyên mẫu.';
const origin = 'http://localhost';
const platform = { env: {}, headers: new Headers() };
globalThis.extraGradingFixture = platform;

// Execute the actual HTTP handlers, with only framework bindings supplied locally.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers')
      return next('data:text/javascript,export const env=globalThis.extraGradingFixture.env', context);
    if (specifier === 'next/headers')
      return next('data:text/javascript,export const headers=()=>globalThis.extraGradingFixture.headers', context);
    try { return next(specifier, context); } catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier + '.ts', context);
      throw error;
    }
  },
});
const requests = await import('../app/api/requests/route.ts');
const lessonRoute = await import('../app/api/lessons/[id]/route.ts');
const draftRoute = await import('../app/api/lessons/[id]/draft/route.ts');
const submissionRoute = await import('../app/api/lessons/[id]/submissions/route.ts');
const feedbackRoute = await import('../app/api/lessons/[id]/feedback/route.ts');
hooks.deregister();

const fixture = {
  ...JSON.parse(readFileSync(new URL('../fixtures/lessons/deutsch-modalverb.json', import.meta.url), 'utf8')
    .replaceAll('key:modalverb-infinitiv', modal)),
  contract: 'lesson-package/3', kind: 'exploration', knowledge: [], gradingMode: 'whole-lesson',
};

function seedNotebook(db, learner) {
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at)
    VALUES(?,?,'Deutsch','skill','active',?,'t','t')`).run(subject, learner, learner);
  const skills = [modal, dative, 'sk_cccccccccccccccccccc', 'sk_dddddddddddddddddddd', 'sk_eeeeeeeeeeeeeeeeeeee'];
  for (const [index, id] of skills.entries()) {
    const name = ['Modalverb', 'Dativ', 'Satzstellung', 'Zeitangaben', 'Trennbare Verben'][index];
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES(?,?,?,?,?,'active','user','t','t')`).run(id, subject, learner, 'skill-' + index, name);
    db.sqlite.prepare(`INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,situation,skill_ids,requires,band,kind,status,origin,created_at,updated_at)
      VALUES(?,?,?,?,?,'Vận dụng','',?,'[]',2,'new',?,'migration','t','t')`)
      .run('step_' + id.slice(3), learner, subject, index + 1, name, JSON.stringify([id]), index === 0 ? 'practising' : 'planned');
  }
}

const cases = {
  personal: [
    ['mua bánh', 'Paul möchte einen Kuchen kaufen.'],
    ['lên kế hoạch mua cà phê', 'Ich möchte Kaffee kaufen.'],
    ['đặt một bàn ở quán ăn', 'Wir möchten einen Tisch reservieren.'],
    ['đến quầy thanh toán', 'Wir müssen zur Kasse gehen.'],
    ['trả tiền bằng thẻ', 'Ich kann mit Karte bezahlen.'],
    ['mang túi theo', 'Du musst eine Tasche mitbringen.'],
  ],
  practice: [
    ['đi tới nhà ga', 'Ich muss zum Bahnhof gehen.'],
    ['lên tàu lúc chín giờ', 'Wir können um neun Uhr einsteigen.'],
    ['mua vé đi Hamburg', 'Ich möchte eine Fahrkarte nach Hamburg kaufen.'],
    ['đổi tàu ở Lübeck', 'Sie müssen in Lübeck umsteigen.'],
    ['đợi ở sân ga số ba', 'Ihr könnt am Gleis drei warten.'],
    ['gọi người bán vé', 'Er möchte den Verkäufer anrufen.'],
  ],
};

function planReply(context, target = modal) {
  const personal = context.adaptive.mode === 'personal';
  const items = cases[context.adaptive.mode].map(([topic, solution], index) => ({
    ...fixture.items[2], id: 'i' + (index + 1), input: index < 3 ? 'short' : 'long',
    prompt: 'Dùng Modalverb để viết câu về việc ' + topic + '.',
    rubric: [
      { criterion: 'Dùng đúng động từ khuyết thiếu', points: 1, skill: target },
      { criterion: 'Dùng động từ chính ở dạng nguyên mẫu', points: 1, skill: target },
    ],
    skills: [target], solution, difficulty: context.adaptive.difficulty.min, estMinutes: index < 3 ? 2 : 3,
  }));
  const [book] = context.subjects;
  return {
    contract: 'plan-result/1', contextHash: context.contextHash, summary: context.adaptive.reason,
    subjects: [{
      subjectId: book.subjectId, expectedRevision: book.revision, expectedOpenPrimaryLessonId: book.slot.openPrimaryLessonId,
      action: 'no_action', reason: context.adaptive.reason, skillChanges: [], primaryLesson: null, reviewSet: null,
      masteryProposals: [], progressSummary: '', requestsHandled: [],
    }],
    explorations: [{
      requestId: context.explorations[0].requestId, subjectId: subject, action: 'assign', reason: context.adaptive.reason,
      lesson: {
        ...fixture, kind: personal ? 'exploration' : 'remediation', title: personal ? 'Modalverb khi mua sắm' : 'Modalverb ở ga tàu',
        estMinutes: context.adaptive.minutes, targetSkills: [target],
        stages: [{ stage: 'retrieval', itemIds: ['i1','i2'] }, { stage: 'sheet', itemIds: [] },
          { stage: 'guided', itemIds: ['i3','i4'] }, { stage: 'independent', itemIds: ['i5','i6'] }],
        items,
      },
    }],
  };
}

function assessReply(context, mistake) {
  return {
    contract: 'assess-result/1', contextHash: context.contextHash, summary: 'Kiểm tra dạng nguyên mẫu.',
    grades: context.attempts.map(attempt => {
      const partial = mistake && attempt.itemId === 'i1';
      return {
        attemptId: attempt.attemptId, result: partial ? 'partial' : 'correct', score: partial ? 0.5 : 1,
        rubricScores: attempt.rubric.map((criterion, index) => ({
          criterion: criterion.criterion, points: partial && index === 1 ? 0 : criterion.points, max: criterion.points,
        })),
        feedback: partial ? feedback : 'Đúng yêu cầu của câu.',
        correction: partial ? cases.personal[0][1] : attempt.answer,
        errors: partial ? [{ skillId: modal, patternId: null, label, category: 'application', evidence: 'kauft' }] : [],
        checkItem: null,
      };
    }),
    diagnosis: [], masteryProposals: [], errorPatternUpdates: [], reviewProposals: [], recheckDecision: null,
  };
}

test('authenticated Luyện thêm admits, saves and grades personal and confirmed-mistake extra lessons', async t => {
  const db = memoryDb({ through: '0102' });
  t.after(() => db.sqlite.close());
  const start = new Date('2026-12-19T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const tick = time => {
    const date = new Date(time);
    t.mock.timers.setTime(+date);
    db.setSqlClock(date);
  };
  tick(start);
  const sent = [];
  const env = {
    DB: db, HOUSEHOLD_GATE: 'passphrase', PROFILE_COOKIE_SECRET: 'fixture-signing-value-offline-only',
    OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'offline-transport-placeholder', AI_QUEUE: { send: async body => sent.push(body) },
  };
  Object.assign(platform.env, env);
  const network = t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected network request'); });
  const { id: learner } = await createProfile(db, { displayName: 'Hồ sơ kiểm thử' });
  const { id: other } = await createProfile(db, { displayName: 'Hồ sơ đối chứng' });
  const signIn = async id => { platform.headers = new Headers({ cookie: 'lh_profile=' + await signValue(env.PROFILE_COOKIE_SECRET, id) }); };
  await signIn(learner);
  seedNotebook(db, learner);
  const sql = query => db.sqlite.prepare(query);
  const request = (path, method = 'GET', body) => new Request(origin + path, {
    method, headers: { origin }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const params = id => ({ params: Promise.resolve({ id }) });
  async function json(response, status = 200) {
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  }
  async function submit(id, answers, stage = null, itemIds = null) {
    const path = '/api/lessons/' + id;
    const draft = await json(await draftRoute.PUT(request(path + '/draft', 'PUT', { revision: 0, answers }), params(id)));
    const input = { clientSubmissionId: crypto.randomUUID(), draftRevision: draft.revision, ...(stage ? { stage, itemIds } : {}) };
    const post = () => submissionRoute.POST(request(path + '/submissions', 'POST', input), params(id));
    const { submission } = await json(await post());
    assert.equal((await json(await post())).submission.id, submission.id);
    return submission;
  }
  function readJob(id) {
    return sql('SELECT * FROM ai_jobs WHERE id=?').get(id);
  }
  const planJob = id => sql("SELECT * FROM ai_jobs WHERE ref_id=? AND kind='plan'").get(id);
  const work = id => sql('SELECT * FROM assessment_work WHERE submission_id=?').get(id);
  const requestRow = id => sql('SELECT * FROM learner_requests WHERE id=?').get(id);
  let transportCalls = 0;
  async function consume(id, reply) {
    const index = sent.findIndex(body => body.jobId === id);
    assert.ok(index >= 0, 'Expected committed job to dispatch');
    const [message] = sent.splice(index, 1);
    assert.equal(message?.jobId, id);
    let acknowledgement = 0;
    let transportAssertion;
    await consumeOpenAi({ messages: [{
      body: message, ack: () => acknowledgement++, retry: () => assert.fail('Unexpected Queue retry'),
    }] }, env, () => 'Hợp đồng kiểm thử ngoại tuyến', async (url, init) => {
      transportCalls++;
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const job = readJob(id);
      try {
        assert.equal(job.status, 'leased');
        assert.equal(job.openai_calls >= 1, true);
        const context = JSON.parse(job.context_snapshot);
        if (job.kind === 'assess') assert.equal(JSON.parse(init.body).text.format.type, 'json_schema');
        return Response.json({ ...solReceipt, output: [{ type: 'message', content: [
          { type: 'output_text', text: JSON.stringify(reply(context, job.openai_calls)) },
        ] }] });
      } catch (error) { transportAssertion = error; throw error; }
    });
    if (transportAssertion) throw transportAssertion;
    assert.equal(acknowledgement, 1);
    const saved = readJob(id);
    assert.equal(saved.status, 'succeeded', saved.error);
    return JSON.parse(saved.outcome);
  }

  const primary = await insertLessonV2(db, {
    learnerId: learner, subjectId: subject, day: '2026-12-19', lesson: { ...fixture, kind: 'new' },
  });
  const primaryDraft = { i3: { answer: 'Bản nháp tổng hợp đang làm.' } };
  await json(await draftRoute.PUT(request('/api/lessons/' + primary + '/draft', 'PUT', { revision: 0, answers: primaryDraft }), params(primary)));
  const primaryState = () => sql('SELECT * FROM learning_lessons WHERE id=?').get(primary);
  const preservedPrimary = primaryState();
  const previous = structuredClone(fixture);
  delete previous.gradingMode;
  previous.items[0].choices[0].errorLabel = label;
  const oldLesson = await insertLessonV2(db, { learnerId: learner, subjectId: subject, day: '2026-12-19', lesson: previous });
  const old = await submit(oldLesson, { i1: { answer: '["a"]' } }, 'retrieval', ['i1']);
  assert.equal(old.status, 'graded');
  const pattern = () => sql('SELECT * FROM error_patterns WHERE skill_id=? AND label=?').get(modal, label);
  assert.equal(pattern().confidence, 'suspected');

  tick('2026-12-20T10:00:00Z');
  async function create(mode, note) {
    const input = { mode, note, subjectId: subject, clientRequestId: crypto.randomUUID() };
    const post = async () => {
      // The SQLite fixture replaces every literal 'now', including the urgency label.
      // This on-demand handler takes its timestamps from the simulated JS clock.
      db.setSqlClock(undefined);
      try { return await requests.POST(request('/api/requests', 'POST', input)); }
      finally { db.setSqlClock(new Date()); }
    };
    await signIn(other);
    assert.equal((await post()).status, 404);
    await signIn(learner);
    const { request: saved } = await json(await post(), 201);
    assert.equal(saved.mode, mode);
    assert.equal(saved.resultLessonId, null);
    assert.equal((await json(await post(), 201)).request.id, saved.id);
    const plan = planJob(saved.id);
    assert.equal(requestRow(saved.id).job_id, plan.id);
    assert.equal(sent.filter(message => message.jobId === plan.id).length, 1);
    return { saved, plan };
  }
  async function delivered({ saved, plan }, reply) {
    const outcome = await consume(plan.id, reply);
    assert.equal(outcome.extraLessonIds.length, 1);
    const [lessonId] = outcome.extraLessonIds;
    const receiptUrl = '/api/requests?id=' + saved.id;
    assert.equal((await json(await requests.GET(request(receiptUrl)))).request.resultLessonId, lessonId);
    const row = sql('SELECT * FROM learning_lessons WHERE id=?').get(lessonId);
    assert.equal(row.origin_job_id, plan.id);
    assert.equal(row.user_id, learner);
    assert.equal(row.subject_id, subject);
    assert.equal(row.slot, 'extra');
    const page = await json(await lessonRoute.GET(request('/api/lessons/' + lessonId), params(lessonId)));
    assert.equal(page.lesson.id, lessonId);
    return { lessonId, row };
  }
  async function grade(extra, mode, mistake = false) {
    const answers = Object.fromEntries(cases[mode].map(([, solution], index) =>
      ['i' + (index + 1), { answer: mistake && index === 0 ? 'Paul möchte einen Kuchen kauft.' : solution }]));
    const saved = await submit(extra.lessonId, answers);
    assert.equal(saved.assessmentState, 'handoff');
    assert.equal(work(saved.id).job_id, null);
    await redispatchOpenAi(env, new Date());
    const linked = work(saved.id);
    assert.equal(linked.phase, 'linked', linked.reason);
    assert.equal(linked.sends, 1);
    assert.equal(sql('SELECT ai_job_id FROM submissions WHERE id=?').get(saved.id).ai_job_id, linked.job_id);
    const outcome = await consume(linked.job_id, context => {
      assert.equal(context.lesson.lessonId, extra.lessonId);
      assert.deepEqual(context.attempts.map(attempt => attempt.attemptId), saved.attempts.map(attempt => attempt.id));
      for (const attempt of context.attempts) assert.equal(attempt.answer, answers[attempt.itemId].answer);
      return assessReply(context, mistake);
    });
    const data = await json(await feedbackRoute.GET(request('/api/lessons/' + extra.lessonId + '/feedback'), params(extra.lessonId)));
    const [view] = data.submissions;
    assert.equal(view.id, saved.id);
    assert.equal(view.assessmentState, 'ready');
    assert.deepEqual(view.attempts.map(attempt => attempt.id), saved.attempts.map(attempt => attempt.id));
    assert.deepEqual(sql('SELECT id FROM grades WHERE job_id=? ORDER BY id').all(linked.job_id).map(grade => grade.id), [...outcome.gradeIds].sort());
    assert.equal(view.attempts[0].feedback, mistake ? feedback : 'Đúng yêu cầu của câu.');
    assert.equal(view.attempts[0].score, mistake ? 0.5 : 1);
    return view;
  }

  const typed = await create('personal', '  Ôn cách mua sắm với Modalverb  ');
  assert.equal(typed.saved.text, 'Ôn cách mua sắm với Modalverb');
  const personalLesson = await delivered(typed, context => {
    assert.equal(context.adaptive.reasonCode, 'personal');
    assert.equal(context.explorations[0].text, typed.saved.text);
    return planReply(context);
  });
  const typedGrade = await grade(personalLesson, 'personal', true);
  assert.equal(pattern().confidence, 'confirmed');
  assert.equal(pattern().status, 'open');
  assert.deepEqual(JSON.parse(pattern().example_attempt_ids), [old.attempts[0].id, typedGrade.attempts[0].id]);

  tick('2026-12-20T10:16:00Z');
  await redispatchOpenAi(env, new Date());
  assert.equal(work(typedGrade.id).phase, 'settled');
  const blank = await create('learn', '');
  const remediation = await delivered(blank, (context, call) => {
    assert.equal(context.adaptive.reasonCode, 'confirmed_error');
    assert.deepEqual(context.adaptive.targetSkills, [modal]);
    assert.equal(requestRow(blank.saved.id).result_lesson_id, null);
    // The first reply references a valid notebook skill unrelated to the mistake.
    // It must be rejected before the second reply can save a lesson.
    return planReply(context, call === 1 ? dative : modal);
  });
  assert.equal(readJob(blank.plan.id).openai_calls, 2);
  assert.equal(remediation.row.kind, 'remediation');
  assert.ok(JSON.parse(remediation.row.reason_refs).includes('confirmed_error'));
  assert.deepEqual(JSON.parse(remediation.row.payload).targetSkills, [modal]);
  const blankGrade = await grade(remediation, 'practice');
  tick('2026-12-20T10:22:00Z');
  await redispatchOpenAi(env, new Date());
  assert.equal(work(blankGrade.id).phase, 'settled');
  assert.equal(work(blankGrade.id).slot, null);
  const originalFeedback = await json(await feedbackRoute.GET(
    request('/api/lessons/' + personalLesson.lessonId + '/feedback'), params(personalLesson.lessonId),
  ));
  assert.deepEqual(originalFeedback.submissions, [typedGrade]);
  assert.equal(sql("SELECT count(*) AS n FROM learning_lessons WHERE origin_job_id IN (?,?)").get(typed.plan.id, blank.plan.id).n, 2);
  assert.deepEqual(primaryState(), preservedPrimary);
  assert.equal(sent.length, 0);
  assert.equal(transportCalls, 5);
  assert.equal(network.mock.callCount(), 0);
});
