import { solReceipt } from './fixtures/sol-receipt.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { goalListenBank } from '../lib/audio/goal-listen-bank.ts';
import { goalListenDifficulty } from '../lib/contracts/goal-assignment.ts';
import { planContext, planResult } from '../lib/contracts/ai-common.ts';
import { buildPlanContext } from '../lib/ai-jobs/context/plan.ts';
import { canonical, contextHash } from '../lib/ai-jobs/context/common.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { enqueue } from '../lib/ai-jobs/queue.ts';
import { createRequest } from '../lib/requests/service.ts';
import { compactOpenAiContext, PLAN_CONTEXT_BYTES, processJob, systemPrompt } from '../lib/ai/job.mjs';
import { openAiEngine } from '../lib/ai/openai.mjs';
import { sha256Hex } from '../lib/hash.ts';
import { memoryDb } from './d1-adapter.mjs';

const learnerId = 'synthetic-adult';
const subjectId = 'sub_synthetic';
const now = new Date('2026-12-09T14:00:00Z');
const client = { id: 'fixture', scopes: ['jobs:plan'], purposes: ['daily', 'initial', 'request'],
  triggers: ['scheduled', 'on_demand'], learnerIds: [learnerId] };
const capabilities = ['lesson-v3', 'adaptive-plan', 'roadmap-v2', 'goal-assignment-v1'];
const bindings = {
  GOAL_ASSIGNMENT_WRITER: JSON.stringify({ fromDay: '2026-12-09', learnerIds: [learnerId] }),
  OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'synthetic-placeholder', UPLOADS: {},
  OPENAI_GOAL_LISTEN_LEARNER_IDS: learnerId, OPENAI_GOAL_LISTEN_SUBJECT_IDS: subjectId,
};
const sample = JSON.parse(readFileSync(new URL('../fixtures/lessons/deutsch-modalverb.json', import.meta.url), 'utf8'));

async function seed(t, { purpose = 'daily', locale = 'de-DE', entryId, maxDifficulty = 5,
  requestKind = 'explore', adaptiveBand } = {}) {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  const goal = locale === 'de-DE' ? 'Luyện nghe tiếng Đức' : 'Luyện nghe tiếng Trung';
  const status = purpose === 'initial' ? 'setup' : 'active';
  db.sqlite.prepare(`INSERT INTO user(id,name,email,email_verified,created_at,updated_at,role,status)
    VALUES(?,'Demo','issuer@example.test',1,1,1,'learner','active')`).run(learnerId);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role) VALUES(?,60,'t','adult')").run(learnerId);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,ai_enabled,goal,created_by,created_at,updated_at,opening_protocol,setup_protocol,limits,legacy_track)
    VALUES(?,?,'Sổ thử','skill',?,1,?,?,'t','t',?,?,?,?)`)
    .run(subjectId, learnerId, status, goal, learnerId, Number(purpose === 'initial'), 1,
      JSON.stringify({ maxDifficulty, allowNewTopics: true, maxNewSkillsPerWeek: 3 }), purpose === 'initial' ? null : 'Deutsch');
  let jobId;
  const env = { ...bindings };
  if (adaptiveBand) {
    env.ADAPTIVE_PILOT_SUBJECT_ID = subjectId;
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,path_order,prerequisites,status,origin,created_at,updated_at)
      VALUES('sk_focuscap',?,?,'focus-cap','Kỹ năng thử',1,'[]','active','ai','t','t')`).run(subjectId, learnerId);
    db.sqlite.prepare(`INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,situation,skill_ids,requires,band,kind,status,origin,created_at,updated_at)
      VALUES('step-cap',?,?,1,'Luyện thử','Mục tiêu','Bối cảnh','["sk_focuscap"]','[]',?,'new','planned','migration','t','t')`)
      .run(learnerId, subjectId, adaptiveBand);
  }
  if (purpose === 'request') {
    const request = await createRequest(db, env, learnerId, learnerId, {
      kind: requestKind, subjectId, text: 'Luyện tình huống thực tế', urgency: 'now',
    }, now);
    jobId = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(request.id).job_id;
  } else {
    jobId = (await enqueue(db, env, { learnerId, subjectId, kind: 'plan', purpose }, now)).id;
  }
  assert.ok(jobId);
  const job = await readJob(db, jobId);
  assert.equal(job.assignment_protocol, 1);
  const subject = db.sqlite.prepare('SELECT revision FROM subjects WHERE id=?').get(subjectId);
  const entry = goalListenBank.find(item => entryId ? item.id === entryId : item.audio.lang === locale);
  const grant = { jobId, learnerId, subjectId, listen: {
    protocol: 1, locale, maxItems: 1, optional: true,
    voices: { f: 'openai:gpt-realtime-2.1-mini:marin', m: 'openai:gpt-realtime-2.1-mini:cedar' },
    basis: { subjectRevision: subject.revision, goalHash: await sha256Hex(JSON.stringify(goal)) },
    bankVersion: 1, renderManifestVersion: 1, renderManifestSha256: 'a'.repeat(64), entryId: entry.id,
    entryDigest: entry.sha256, byteDigests: { f: '1'.repeat(64), m: '2'.repeat(64) },
  } };
  const input = {
    kinds: ['plan'], max: 1, jobId, capabilities,
    runner: { name: 'fixture', version: '1', model: 'offline' },
  };
  return { db, grant, entry, input, job };
}

async function claim({ db, input }, internal, env = bindings) {
  const [lease] = await leaseJobs(db, client, input, 'local', now, env, internal);
  assert.ok(lease);
  const job = await readJob(db, lease.jobId);
  const context = JSON.parse(job.context_snapshot);
  assert.equal(job.context_hash, context.contextHash);
  assert.equal(context.contextHash, await contextHash({ ...context, contextHash: undefined }));
  return { lease, context };
}

test('explicit verified grants persist one scoped, hashed entry for daily DE and request ZH', async t => {
  for (const [purpose, locale] of [['daily', 'de-DE'], ['request', 'zh-CN']]) {
    const data = await seed(t, { purpose, locale, requestKind:'extra_practice' });
    const { context } = await claim(data, { goalListenGrant: data.grant });
    assert.deepEqual(context.goalAssignment.listen, data.grant.listen);
    assert.deepEqual(context.goalAssignment.listeningLanguages, [locale]);
    assert.ok(!('tts' in context));
    assert.deepEqual(planContext.parse(context), context);
    for (const invalid of [
      { ...data.grant.listen, entryDigest: 'f'.repeat(64) },
      { ...data.grant.listen, renderManifestSha256: 'invalid' },
      { ...data.grant.listen, renderManifestVersion: 2 },
      { ...data.grant.listen, byteDigests: { ...data.grant.listen.byteDigests, extra: 'f'.repeat(64) } },
      { ...data.grant.listen, selector: 'unsupported' },
    ]) {
      const altered = structuredClone(context);
      altered.goalAssignment.listen = invalid;
      assert.equal(planContext.safeParse(altered).success, false);
    }
    const altered = structuredClone(context);
    altered.goalAssignment.listeningLanguages = [locale, 'vi-VN'];
    assert.equal(planContext.safeParse(altered).success, false);
  }
});

test('an exploration with a copied Goal audio grant receives a text authoring context', async t => {
  const data = await seed(t,{purpose:'request',locale:'zh-CN',requestKind:'explore'});
  const {context} = await claim(data,{goalListenGrant:data.grant});
  assert.equal(context.explorations[0].kind,'explore');
  assert.equal(context.goalAssignment.listen,undefined);
  assert.deepEqual(context.goalAssignment.listeningLanguages,[]);
});

test('public-capability-like input has the identical text snapshot even with TTS and a copied grant', async t => {
  const data = await seed(t);
  const old = await buildPlanContext(data.db, data.job, 'local', true);
  Object.assign(data.input, {
    capabilities: [...capabilities, 'tts', 'goal-listen-v1'],
    ttsVoices: { 'de-DE': data.grant.listen.voices },
    goalListenGrant: data.grant,
  });
  const { context } = await claim(data);
  assert.deepEqual(context, old);
  assert.deepEqual(context.goalAssignment.listeningLanguages, []);
  assert.ok(!('tts' in context) && !('listen' in context.goalAssignment));
});

test('a pin that would exceed the context cap leaves the original text-only snapshot', async t => {
  const data = await seed(t);
  const { db, job } = data;
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,path_order,prerequisites,status,origin,created_at,updated_at)
    VALUES('sk_limitcase',?,?,'cap-test','Kỹ năng thử',1,'[]','active','ai','t','t')`).run(subjectId, learnerId);
  db.sqlite.prepare(`INSERT INTO skill_states(skill_id,learner_id,subject_id,mastery,mastery_ceiling,dim_knowledge,
    dim_recognition,dim_application,dim_retention,attempts_total,evidence_hash,recompute_token,updated_at)
    VALUES('sk_limitcase',?,?,'introduced','introduced',0,0,0,0,0,'h','t','t')`).run(learnerId, subjectId);
  const baseline = await buildPlanContext(db, job, 'local', true);
  const cap = 128 * 1024;
  const exposure = { ['x'.repeat(cap - Buffer.byteLength(JSON.stringify(baseline)) - 100)]: 1 };
  db.sqlite.prepare('UPDATE skill_states SET recent_exposure=?').run(JSON.stringify(exposure));
  const text = await buildPlanContext(db, job, 'local', true);
  const bytes = Buffer.byteLength(JSON.stringify(text));
  assert.ok(bytes <= cap && cap - bytes < Buffer.byteLength(JSON.stringify(data.grant.listen)));
  const { context } = await claim(data, { goalListenGrant: data.grant });
  assert.deepEqual(context, text);
});

test('binding and current D1 eligibility can withhold an internal grant', async t => {
  const cases = [
    ['wrong job', ({ grant }) => { grant.jobId = 'another'; }],
    ['wrong subject', ({ grant }) => { grant.subjectId = 'another'; }],
    ['wrong learner', ({ grant }) => { grant.learnerId = 'another'; }],
    ['subject revision changed', ({ db }) => db.sqlite.exec('UPDATE subjects SET revision=revision+1')],
    ['goal changed', ({ db }) => db.sqlite.exec("UPDATE subjects SET goal='Luyện nghe tiếng Trung'")],
    ['child profile', ({ db }) => db.sqlite.exec("UPDATE learner_settings SET role='child'")],
    ['guardian attached', ({ db }) => db.sqlite.prepare("INSERT INTO guardians VALUES('other',?,'other','t')").run(learnerId)],
    ['tts disabled', ({ db }) => db.sqlite.prepare("INSERT INTO ai_subject_controls VALUES(?,1,0,'other','t')").run(subjectId)],
    ['retry key', ({ db }) => db.sqlite.exec("UPDATE ai_jobs SET dedupe_key=dedupe_key||':r1'")],
    ['missing learner allowlist', (_, env) => { delete env.OPENAI_GOAL_LISTEN_LEARNER_IDS; }],
    ['wrong subject allowlist', (_, env) => { env.OPENAI_GOAL_LISTEN_SUBJECT_IDS = subjectId + '-suffix'; }],
    ['disabled authoring', (_, env) => { env.OPENAI_ENABLED = 'false'; }],
    ['missing private storage', (_, env) => { delete env.UPLOADS; }],
  ];
  for (const [label, change] of cases) await t.test(label, async sub => {
    const data = await seed(sub);
    const env = { ...bindings };
    change(data, env);
    const { context } = await claim(data, { goalListenGrant: data.grant }, env);
    assert.deepEqual(context.goalAssignment.listeningLanguages, []);
    assert.ok(!('listen' in context.goalAssignment) && !('tts' in context));
  });
  for (const options of [{ purpose: 'initial' }, { entryId: 'de-bus-stop-v1', maxDifficulty: 1 }]) {
    const data = await seed(t, options);
    const { context } = await claim(data, { goalListenGrant: data.grant });
    assert.deepEqual(context.goalAssignment.listeningLanguages, []);
  }
});

function draftFor(context, entry) {
  const subject = context.subjects[0];
  const items = sample.items.slice(0, 4).map((source, i) => {
    const item = { ...source, activity: 'apply', input: 'short', estMinutes: 2, attachment: 'none',
      rubric: [{ criterion: 'Nêu đúng chi tiết', points: 1 }, { criterion: 'Giải thích rõ', points: 1 }],
      ...(i === 3 && { audio: structuredClone(entry.audio), difficulty: goalListenDifficulty(entry.audio.rate)[0] }),
    };
    delete item.choices;
    delete item.key;
    return item;
  });
  const lesson = { ...sample, contract: 'lesson-package/3', gradingMode: 'whole-lesson', knowledge: [],
    estMinutes: 8, items, stages: [{ stage: 'sheet', itemIds: [] }, { stage: 'independent', itemIds: items.map(item => item.id) }] };
  const draft = {
    contract: 'plan-result/1', contextHash: context.contextHash, summary: 'Bài thử',
    goalAssignment: { protocol: 1, scenario: { protocol: 1, situation: 'Mua bánh', objective: 'Chọn bánh', output: 'Ghi món đã chọn',
      sourceIds: [], steps: items.map((item, index) => ({ id: 'step-' + index, label: 'Thử', reason: 'Luyện tập',
        items: [{ id: item.id, skill: item.skills[0], modality: item.audio ? 'listen' : 'domain' }] })) } },
    subjects: [{ subjectId, expectedRevision: subject.revision, expectedOpenPrimaryLessonId: null, action: 'assign',
      reason: 'Thử', skillChanges: [], primaryLesson: lesson, reviewSet: null, masteryProposals: [],
      progressSummary: 'Thử', requestsHandled: [] }],
    explorations: [],
  };
  if (context.purpose === 'request') {
    Object.assign(draft.subjects[0], { action: 'no_action', primaryLesson: null });
    draft.explorations = [{ requestId: context.explorations[0].requestId, action: 'assign', subjectId, lesson, reason: 'Thử' }];
  }
  return { draft, lesson };
}

async function runWriter(data, mutate, validate, { maxRounds, tamperContext, save, state, useOpenAiAdapter = false } = {}) {
  const { lease, context } = await claim(data, { goalListenGrant: data.grant });
  const { draft, lesson } = draftFor(context, data.entry);
  const calls = { engine: [], dry: [], submitted: [], failed: [] };
  const never = () => assert.fail('Goal writer invoked speech or upload');
  await tamperContext?.(context);
  const before = structuredClone(context);
  const makeReply = () => {
    const output = structuredClone({ draft, lesson });
    mutate?.(output, calls.engine.length);
    return output.draft;
  };
  const engine = useOpenAiAdapter ? openAiEngine({
    apiKey: 'fixture', kind: 'plan', purpose: lease.purpose,
    fetcher: async (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      calls.engine.push(JSON.parse(init.body));
      return Response.json({ ...solReceipt,
        output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(makeReply()) }] }] });
    },
  }) : {
    name: 'openai',
    async run(prompt) {
      calls.engine.push(prompt);
      return { json: makeReply(), usage: { model: 'fixture', inputTokens: 0, outputTokens: 0, ms: 0 } };
    },
  };
  const outcome = await processJob({
    async context() { return context; },
    async fail(_, reason, retryable) { calls.failed.push({ reason, retryable }); },
    async result(_, result, dryRun) {
      (dryRun ? calls.dry : calls.submitted).push(result);
      assert.ok(planResult.safeParse(result).success);
      return (dryRun ? validate?.(result, calls.dry.length) : save?.(result, calls.submitted.length)) ?? { status: 200 };
    },
    async state() { return state?.(calls) ?? { status: 'succeeded' }; },
    putBinary: never, uploadSpeech: never,
  }, lease, engine, { getPrompt: useOpenAiAdapter ? systemPrompt : () => 'Fixture', maxRounds, prepareAudio: never, renderAudio: never });
  assert.deepEqual(context, before);
  return { ...calls, outcome };
}

const missing = { status: 422, body: { errors: [{ code: 'goal_audio_missing', path: '/items' }] } };

test('writer schema and prompt pin one AudioSpec and never call speech or upload', async t => {
  for (const [purpose, locale] of [['daily', 'de-DE'], ['request', 'zh-CN']]) {
    const data = await seed(t, { purpose, locale, requestKind:'extra_practice' });
    const run = await runWriter(data);
    assert.equal(run.outcome.status, 'succeeded');
    const [{ schema, system, user }] = run.engine;
    const field = purpose === 'daily' ? schema.properties.subjects.items.properties.primaryLesson
      : schema.properties.explorations.items.properties.lesson;
    const items = field.anyOf[0].properties.items;
    assert.equal(items.maxContains, 1);
    assert.deepEqual(items.items.anyOf[0].properties.audio.const, data.entry.audio);
    assert.match(system, /modality=listen/);
    assert.ok(user.includes(data.entry.audio.lines[0].text));
    assert.ok(!user.includes(data.grant.listen.renderManifestSha256));
    assert.equal(run.submitted.length, 1);
  }
});

test('provider context budget excludes the internal pin and omits the dialogue if it cannot fit', async t => {
  for (const offerAudio of [true, false]) {
    const data = await seed(t);
    let originalHash;
    const run = await runWriter(data, ({ draft, lesson }) => {
      if (!offerAudio) {
        delete lesson.items[3].audio;
        draft.goalAssignment.scenario.steps[3].items[0].modality = 'domain';
      }
    }, undefined, {
      tamperContext: async context => {
        context.subjects[0].roadmap = [{ title: 'Thử', objective: 'Thử', situation: 'Thử',
          mode: 'new', skills: ['key:test'], requires: [''] }];
        const prompt = compactOpenAiContext({ ...context, goalAssignment: {
          ...context.goalAssignment, listen: undefined, listeningLanguages: [],
        } });
        prompt.learner = { ...prompt.learner, displayName: 'Người học', personalPrompt: '' };
        const bytes = value => Buffer.byteLength(JSON.stringify(value));
        const textBytes = bytes(prompt);
        const withAudio = bytes({ ...prompt, goalAssignment: {
          ...prompt.goalAssignment, listen: { audio: data.entry.audio }, listeningLanguages: [data.entry.audio.lang],
        } });
        const withPin = bytes({ ...prompt, goalAssignment: context.goalAssignment });
        assert.ok(withPin > withAudio);
        const limit = offerAudio ? Math.floor((withPin + withAudio) / 2) : withAudio - 20;
        context.subjects[0].roadmap[0].requires[0] = 'x'.repeat(PLAN_CONTEXT_BYTES - limit);
        assert.ok(textBytes + context.subjects[0].roadmap[0].requires[0].length <= PLAN_CONTEXT_BYTES);
        context.contextHash = await contextHash({ ...context, contextHash: undefined });
        originalHash = context.contextHash;
      },
    });
    assert.equal(run.outcome.status, 'succeeded');
    const payload = JSON.parse(run.engine[0].user.match(/<context>\n(.*)\n<\/context>/u)[1]);
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= PLAN_CONTEXT_BYTES);
    assert.deepEqual(payload.goalAssignment.listen, offerAudio ? { audio: data.entry.audio } : undefined);
    assert.equal(payload.contextHash, originalHash);
    assert.equal(run.submitted[0].contextHash, originalHash);
    const stored = JSON.parse((await readJob(data.db, data.job.id)).context_snapshot);
    assert.deepEqual(stored.goalAssignment.listen, data.grant.listen);
  }
});

test('writer rejects raw mutations, recall and competency, out-of-band difficulty, and tampered context', async t => {
  const cases = [
    ({ lesson }) => { lesson.items[3].audio.lines[0].text += ' '; },
    ({ lesson }) => { lesson.items[3].audio.maxPlays = 3; },
    ({ lesson }) => { lesson.items[2].audio = lesson.items[3].audio; },
    ({ lesson }) => { lesson.items[3].activity = 'recall'; },
    ({ lesson }) => { lesson.items[3].difficulty = lesson.items[3].difficulty === 1 ? 5 : 1; },
    ({ draft }) => { draft.goalAssignment.scenario.recallItemId = 'i4'; },
    ({ draft }) => { draft.goalAssignment.scenario.steps[3].items[0].competency = 'write'; },
  ];
  for (const mutate of cases) {
    const run = await runWriter(await seed(t), mutate, undefined, { maxRounds: 1 });
    assert.equal(run.outcome.status, 'failed');
    assert.equal(run.dry.length, 0);
  }
  const run = await runWriter(await seed(t), undefined, undefined, {
    maxRounds: 1, tamperContext: context => { context.goalAssignment.listen.byteDigests.f = '3'.repeat(64); },
  });
  assert.equal(run.outcome.status, 'failed');
  assert.match(run.engine[0].system, /chỉ|Dùng văn bản cho toàn bộ bài/u);
  assert.equal(run.dry.length, 0);
});

test('confirmed asset loss resubmits only a whole, revalidated text draft', async t => {
  const run = await runWriter(await seed(t), undefined, (_, attempt) => attempt === 1 ? missing : { status: 200 });
  assert.equal(run.outcome.status, 'succeeded');
  assert.equal(run.engine.length, 1);
  assert.equal(run.dry.length, 2);
  assert.deepEqual(run.submitted, [run.dry[1]]);
  const body = run.dry[1];
  assert.deepEqual(body.subjects[0].primaryLesson.stages.at(-1).itemIds, ['i1', 'i2', 'i3']);
  assert.equal(body.subjects[0].primaryLesson.estMinutes, 6);
  assert.equal(body.goalAssignment.scenario.steps.length, 3);
});

test('failed omission allows one text-only repair in the existing budget', async t => {
  const run = await runWriter(await seed(t), undefined, () => missing, { maxRounds: 4 });
  assert.equal(run.outcome.status, 'failed');
  assert.equal(run.engine.length, 2);
  assert.match(run.engine[1].system, /Dùng văn bản cho toàn bộ bài/);
  const repaired = run.engine[1].schema.properties.subjects.items.properties.primaryLesson.anyOf[0];
  assert.ok(repaired.properties.items.items.anyOf.every(branch => !('audio' in branch.properties)));
  assert.equal(run.submitted.length, 0);
  assert.equal(run.failed[0].retryable, false);
});

test('Responses adapter preserves raw Goal audio while cleaning other optional nulls', async t => {
  for (const extraNull of [false, true]) {
    const data = await seed(t);
    const run = await runWriter(data, ({ lesson }) => {
      lesson.items[0].instructions = null;
      if (extraNull) lesson.items[3].audio.lines[0].extra = null;
    }, undefined, { useOpenAiAdapter: true, maxRounds: 1 });
    const [request] = run.engine;
    assert.match(request.instructions, /Với `goalAssignment`, chỉ dùng một câu nghe tùy chọn/);
    assert.match(request.instructions, /Với lượt `adaptive` không có `goalAssignment` hoặc `languagePlan`/);
    assert.match(request.instructions, /Khi soạn lời thoại mới cho lượt không có `goalAssignment`.*maxPlays: 3/u);
    assert.ok(request.input.includes('"maxPlays":2'));
    if (extraNull) {
      assert.equal(run.outcome.status, 'failed');
      assert.equal(run.dry.length, 0);
    } else {
      assert.equal(run.outcome.status, 'succeeded');
      assert.ok(!('instructions' in run.submitted[0].subjects[0].primaryLesson.items[0]));
    }
  }
});

test('Goal extra_practice accepts a null result recipient only for the saved target notebook', async t => {
  for (const [resultId, savedId, expected] of [[null, subjectId, 'succeeded'],
    ['other-notebook', subjectId, 'failed'], [null, 'other-notebook', 'failed']]) {
    const data = await seed(t, { purpose: 'request', requestKind: 'extra_practice' });
    const run = await runWriter(data, ({ draft }) => { draft.explorations[0].subjectId = resultId; }, undefined, {
      maxRounds: 1,
      async tamperContext(context) {
        context.explorations[0].subjectId = savedId;
        context.contextHash = await contextHash({ ...context, contextHash: undefined });
      },
    });
    assert.equal(run.outcome.status, expected);
    assert.equal(run.dry.length, expected === 'succeeded' ? 1 : 0);
  }
});

test('issuer omits an audio rate outside the adaptive range', async t => {
  const rate = goalListenBank.find(item => item.id === 'de-bakery-v1').audio.rate;
  const data = await seed(t, { adaptiveBand: rate === 0.8 ? 5 : 1 });
  assert.equal(data.job.adaptive, 1);
  const { context } = await claim(data, { goalListenGrant: data.grant });
  assert.ok(context.adaptive?.difficulty);
  assert.deepEqual(goalListenDifficulty(rate, 5, context.adaptive.difficulty), []);
  assert.ok(!('listen' in context.goalAssignment));
});

test('writer schema offers only the audio difficulty bands within the adaptive range', async t => {
  const rate = goalListenBank.find(item => item.id === 'de-bakery-v1').audio.rate;
  const run = await runWriter(await seed(t, { adaptiveBand: rate === 0.8 ? 2 : 3 }));
  assert.equal(run.outcome.status, 'succeeded');
  const lesson = run.engine[0].schema.properties.subjects.items.properties.primaryLesson.anyOf[0];
  assert.deepEqual(lesson.properties.items.items.anyOf[0].allOf[0].then.properties.difficulty.enum,
    rate === 0.8 ? [1] : [4]);
});

test('final missing-audio refusal rereads the uncommitted lease before sending revalidated text', async t => {
  let checkedBeforeSecondWrite = false;
  const run = await runWriter(await seed(t), undefined, (_, attempt) => {
    if (attempt === 2) assert.ok(checkedBeforeSecondWrite);
    return { status: 200 };
  }, {
    save: (_, attempt) => attempt === 1 ? missing : { status: 200 },
    state: calls => {
      if (calls.submitted.length === 1) {
        checkedBeforeSecondWrite = true;
        return { status: 'leased', resultHash: null };
      }
      return { status: 'succeeded' };
    },
  });
  assert.equal(run.outcome.status, 'succeeded');
  assert.equal(run.engine.length, 1);
  assert.equal(run.dry.length, 2);
  assert.equal(run.submitted.length, 2);
  assert.deepEqual(run.submitted[1], run.dry[1]);
  assert.ok(run.submitted[1].subjects[0].primaryLesson.items.every(item => !item.audio));
});

test('final missing-audio refusal with a matching saved hash acknowledges the original result', async t => {
  const run = await runWriter(await seed(t), undefined, undefined, {
    save: () => missing,
    state: async calls => ({ status: 'prepared', resultHash: await sha256Hex(canonical(calls.submitted[0])) }),
  });
  assert.equal(run.outcome.status, 'prepared');
  assert.equal(run.dry.length, 1);
  assert.equal(run.submitted.length, 1);
});

test('finalization neither overwrites a different saved hash nor resends after an uncertain audio submission', async t => {
  for (const [known, state] of [[true, { status: 'succeeded', resultHash: 'f'.repeat(64) }],
    [false, { status: 'leased', resultHash: null }]]) {
    let saveCalls = 0;
    let stateCalls = 0;
    await assert.rejects(runWriter(await seed(t), undefined, undefined, {
      save: () => {
        saveCalls++;
        if (known) return missing;
        throw new Error('simulated connection loss');
      },
      state: () => {
        stateCalls++;
        return state;
      },
    }), known ? /goal_audio_missing/ : /simulated connection loss/);
    assert.equal(saveCalls, 1);
    assert.equal(stateCalls, 1);
  }
});
