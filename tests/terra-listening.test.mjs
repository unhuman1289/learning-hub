import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { consumeOpenAi } from '../build/openai-queue.ts';
import { speech } from '../build/openai-tts.ts';
import { setAiControls } from '../lib/ai-controls.ts';
import { OPENAI_REALTIME_VOICE_PREFIX, OPENAI_VOICE_PREFIX, openAiGermanVoices } from '../lib/audio/openai-voices.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { playAudio } from '../lib/audio/playback.ts';
import { readLessonV2 } from '../lib/lesson-v2/store.ts';
import { pcmWavDurationMs } from '../lib/audio/wav.ts';
import { saveDraft } from '../lib/lesson-v2/actions.ts';
import { submitLesson } from '../lib/evidence/submit.ts';
import { queueSubmission } from './legacy-assessment-job.mjs';
import { readJob } from '../lib/ai-jobs/lease.ts';
import { systemPrompt } from '../lib/ai/job.mjs';
import { memoryDb } from './d1-adapter.mjs';
import { seedListeningRequest } from './listening-authoring-fixture.mjs';
import { previousProfileWeek } from '../lib/subjects/notebook-memory-evidence.ts';
import { adaptFromWeeklyPractice } from '../lib/ai-jobs/weekly-profile.ts';

function realtimeFixture(onTurn = () => {}) {
  const handlers = new Map();
  const emit = value => queueMicrotask(() => handlers.get('message')?.({ data: JSON.stringify(value) }));
  const stream = { response_id: 'response', item_id: 'item', output_index: 0, content_index: 0 };
  return { status: 101, webSocket: {
    addEventListener: (type, fn) => handlers.set(type, fn),
    removeEventListener: type => handlers.delete(type),
    accept: () => emit({ type: 'session.created' }),
    close: () => {},
    send(payload) {
      const event = JSON.parse(payload);
      if (event.type === 'session.update') {
        assert.equal(event.session.audio.output.speed, 0.8);
        return emit({ type: 'session.updated', session: event.session });
      }
      assert.equal(event.type, 'response.create');
      const { audio: { output: { voice } }, input } = event.response;
      const text = input[0].content[0].text;
      onTurn(text, voice);
      emit({ type: 'response.created', response: { id: 'response' } });
      emit({ type: 'response.output_audio.delta', ...stream, delta: 'AAA=' });
      emit({ type: 'response.output_audio.done', ...stream });
      emit({ type: 'response.output_audio_transcript.done', ...stream, transcript: text });
      emit({ type: 'response.done', response: { id: 'response', status: 'completed' } });
    },
  }};
}

async function setupTerraFixture(t, { mutate, speech, put, head, retry, weeklyDate, managed = false } = {}) {
  const raw = JSON.parse(readFileSync(new URL('./fixtures/qwen/l4-listening-sample.json', import.meta.url))).listeningSample;
  raw.explorations[0].lesson = JSON.parse(readFileSync(new URL('../fixtures/lessons/deutsch-listening.json', import.meta.url)));
  const lesson = raw.explorations[0].lesson;
  lesson.gradingMode = 'whole-lesson';
  const [choice, listening, short] = lesson.items;
  delete choice.choices;
  delete choice.key;
  delete short.key;
  Object.assign(choice, {
    input: 'short', prompt: 'Nghe và ghi lại giờ hai người đồng ý gặp.',
    rubric: [{ criterion: 'Nêu đúng giờ', points: 1 }, { criterion: 'Phân biệt giờ hẹn với giờ được đề nghị', points: 1 }],
  });
  short.rubric = [{ criterion: 'Dùng um với giờ', points: 1 }, { criterion: 'Giữ giờ hẹn trong đề', points: 1 }];
  short.prompt = 'Viết lại giờ gặp trong câu này bằng tiếng Đức: Wir treffen uns ___ vier Uhr.';
  lesson.items.push(...[
    ['Em sẽ đến lúc mấy giờ nếu đến sớm hơn lịch hẹn lúc bốn giờ một tiếng?', 'Em sẽ đến lúc ba giờ.'],
    ['Viết một câu tiếng Đức hẹn gặp vào lúc chín giờ sáng.', 'Wir treffen uns um neun Uhr morgens.'],
    ['Viết một câu tiếng Đức đề nghị đổi giờ hẹn sang sáu giờ.', 'Können wir uns um sechs Uhr treffen?'],
  ].map(([prompt, solution], index) => ({ ...short, id: 'i' + (index + 4), prompt, solution })));
  lesson.stages[1].itemIds = lesson.items.slice(2).map(item => item.id);
  for (const item of lesson.items) item.estMinutes = item === listening ? 5 : 2;
  const db = memoryDb(managed ? {through:'0102'} : {});
  t.after(() => db.sqlite.close());
  const { subject, learner, request } = await seedListeningRequest(db, { at: new Date() });
  db.sqlite.prepare("UPDATE roadmap_steps SET listening=1 WHERE id='time-2'").run();
  const job = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(request.id);
  if (managed) db.sqlite.prepare("INSERT INTO learner_settings(user_id,role,updated) VALUES(?,'adult','t')").run(learner);
  if (weeklyDate) {
    db.setSqlClock(weeklyDate);
    db.sqlite.prepare("UPDATE subjects SET source_scope='supplemental' WHERE id=?").run(subject.id);
    db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role) VALUES(?,60,?,'adult')").run(learner,weeklyDate.toISOString());
    db.sqlite.prepare("UPDATE learner_requests SET text='Học mới',metadata=json_object('mode','learn') WHERE id=?").run(request.id);
    const {from,through}=previousProfileWeek('2026-12-16');
    db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,completed_at,updated,slot,kind,package_version)
      VALUES('weekly-fixture',?,?,'{}',?,?,?,'extra','review','3')`).run(learner,subject.id,from,through,through);
    for(let i=0;i<6;i++) {
      const key='i'+(i+1), day=i<3?from:through, time=day+'T09:00:00Z';
      db.sqlite.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
        VALUES('weekly-fixture',?,?,?,'independent','recall','short','[]',1,1,'seed','plan','{}',?)`).run(key,learner,subject.id,time);
      db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at,graded_at)
        VALUES(?,?,'weekly-fixture',?,?,'graded',?,?)`).run(key,learner,key,key,time,time);
      db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
        VALUES(?,?,?,'weekly-fixture',?,?,'[]','recall',1,'synthetic','none','lesson','graded',?,?,?)`).run(key,key,learner,key,subject.id,key,day,time);
      db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
        VALUES(?,?,'ai','partial',.5,'',?)`).run(key,key,time);
    }
  }
  const objects = new Map();
  const env = {
    OPENAI_ENABLED:'true', ENVIRONMENT: 'staging', DB: db, OPENAI_API_KEY: 'fixture-key',
    ...(managed && {LEARN_ENGINE_REV2_LISTEN_ENABLED:'true'}),
    UPLOADS: {
      async put(key, bytes, options) {
        if (put) return put();
        assert.equal(options.onlyIf.etagDoesNotMatch, '*');
        assert.equal(options.httpMetadata.contentType, 'audio/wav');
        if (objects.has(key)) return null;
        const object = { bytes, size: bytes.byteLength, customMetadata: options.customMetadata };
        objects.set(key, object);
        return object;
      },
      async head(key) { return head ? head() : objects.get(key) ?? null; },
      async get(key, { range } = {}) {
        const bytes = objects.get(key)?.bytes;
        return bytes && { body: range ? bytes.slice(range.offset, range.offset + range.length) : bytes };
      },
    },
  };
  let acks = 0;
  const batch = { messages: [{ body: { jobId: job.job_id }, ack: () => acks++, retry: retry ?? (() => assert.fail('Unexpected Queue retry')) }] };
  let terraCalls = 0;
  let assessCalls = 0;
  const voicesByText = new Map();
  const fetcher = async (url, init) => {
    if (url === 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini') {
      assert.equal(init.headers.Upgrade, 'websocket');
      if (speech) return speech();
      return realtimeFixture((text, voice) => {
        const voices = voicesByText.get(text) ?? [];
        voices.push(voice);
        voicesByText.set(text, voices);
      });
    }
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    const body = JSON.parse(init.body);
    if (url === 'https://api.openai.com/v1/responses') {
      assert.equal(body.store, false);
      const context = JSON.parse(body.input.split('<context>\n')[1].split('\n</context>')[0]);
      assert.equal(body.model, 'gpt-6.2-sol');
      assert.equal(body.reasoning.effort, 'medium');
      if (body.text.format.type === 'json_schema') {
        assessCalls++;
        assert.equal(context.attempts.length, 6);
        const heard = context.attempts.filter(item => item.transcript);
        assert.deepEqual(heard.map(item => item.input), ['short', 'long']);
        assert.deepEqual(heard.map(item => item.transcript), lesson.items.slice(0, 2).map(item => item.audio.lines));
        assert(context.attempts.every(item => item.rubric.length === 2 && item.solution && !item.autoGrade && !item.key));
        return Response.json({ status: 'completed', model: body.model, usage: { input_tokens: 100, output_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
            contract: 'assess-result/1', summary: 'Đã đối chiếu lời thoại và bài làm.',
            grades: context.attempts.map(item => ({
              attemptId: item.attemptId, result: 'correct', score: 1,
              rubricScores: item.rubric.map(entry => ({ criterion: entry.criterion, points: entry.points, max: entry.points })),
              feedback: 'Đủ ý.', correction: '', errors: [], checkItem: null,
            })),
            diagnosis: [], masteryProposals: [], errorPatternUpdates: [], reviewProposals: [], recheckDecision: null,
          }) }] }],
        });
      }
      terraCalls++;
      assert.equal(body.text.format.type, 'json_object');
      assert.match(body.instructions, /gradingMode: whole-lesson/);
      const schema = JSON.parse(body.input.split('optional fields:\n')[1].split('\nDữ liệu')[0]);
      const lessonSchema = schema.properties.explorations.items.properties.lesson;
      assert.deepEqual(lessonSchema.properties.gradingMode, { const: 'whole-lesson' });
      assert.deepEqual(lessonSchema.properties.estMinutes, { const: 15 });
      assert.equal(lessonSchema.properties.items.minItems, 6);
      assert.equal(lessonSchema.properties.items.maxItems, 8);
      for (const item of lessonSchema.properties.items.prefixItems[0].anyOf) {
        assert(item.required.includes('audio') && item.required.includes('rubric'));
        assert(!item.properties.key);
      }
      assert.equal(context.adaptive.minutes, 15);
      assert.equal(context.learner.targetMinutes, 15);
      assert.deepEqual(context.adaptive.listening, weeklyDate ? {min:1,max:2} : {min:2,max:3});
      if (weeklyDate) {
        const jobRow=await readJob(db,job.job_id);
        assert.equal(context.languagePlan,undefined);
        assert.equal(context.adaptive.needsScaffold,false);
        assert.equal(JSON.parse(jobRow.context_snapshot).weeklyPracticeProof,undefined);
        const textOnly={...context,adaptive:{...context.adaptive,listening:{min:0,max:0}}};
        assert.ok((await adaptFromWeeklyPractice(db,jobRow,textOnly,weeklyDate)).weeklyPracticeProof,
          'the same request and six finalized attempts qualify without listening');
        db.sqlite.prepare(`INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,created_at)
          VALUES('after-text','i1','i1',?,?,'feedback_wrong','synthetic',?)`).run(learner,learner,weeklyDate.toISOString());
      }
      assert.deepEqual(context.tts.languages, ['de-DE']);
      assert.equal(context.learner.displayName, 'Người học');
      const result = structuredClone(raw);
      if (weeklyDate) {
        const newLesson=result.explorations[0].lesson;
        newLesson.kind='new';
        newLesson.sheet={explanation:'Dùng um để chỉ giờ hẹn.',rules:['Đặt um trước giờ.'],examples:[],mistakes:[],tips:[],checklist:[]};
        newLesson.stages.unshift({stage:'sheet',itemIds:[]});
      }
      Object.assign(result.subjects[0], {
        subjectId: subject.id, expectedRevision: context.subjects[0].revision, reason: context.adaptive.reason,
      });
      result.subjects[0].roadmapChanges = [
        { op: 'revise', stepId: 'time-1', fields: { title: 'Tage im Überblick' } },
        { op: 'append', step: {
          title: 'Einen Termin verschieben', objective: 'Nghe và xác nhận giờ hẹn mới.', situation: 'Đổi giờ hẹn',
          skills: ['sk_listeningtime'], requires: [], band: 2, kind: 'new',
        } },
      ];
      Object.assign(result.explorations[0], { subjectId: subject.id, requestId: request.id });
      mutate?.(result.explorations[0].lesson);
      return Response.json({
        status: 'completed', model: body.model, usage: { input_tokens: 100, output_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
        output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }],
      });
    }
    assert.fail('Unexpected OpenAI URL ' + url);
  };
  return { raw, db, subject, learner, job, objects, env, voicesByText,
    run: () => consumeOpenAi(batch, env, systemPrompt, fetcher),
    async assess(jobId) {
      await consumeOpenAi({ messages: [{ body: { jobId }, ack() {}, retry: () => assert.fail('Unexpected assessment retry') }] },
        env, systemPrompt, fetcher);
      assert.equal(assessCalls, 1);
    }, counts: () => ({ terraCalls, acks }),
  };
}

test('legacy CEFR listening stays ordinary even if eligible weekly work is disputed after the draft',async t=>{
  const weeklyDate=new Date('2026-12-16T12:00:00Z');
  t.mock.timers.enable({apis:['Date'],now:weeklyDate});
  const {db,learner,job,objects,run,counts}=await setupTerraFixture(t,{weeklyDate});
  await run();
  const saved=await readJob(db,job.job_id);
  assert.equal(saved.status,'succeeded',saved.error);
  assert.deepEqual(counts(),{terraCalls:1,acks:1});
  assert.equal(db.sqlite.prepare("SELECT speech_calls FROM ai_jobs WHERE id=?").get(job.job_id).speech_calls,12);
  assert.equal(objects.size,4);
  const [lessonId]=JSON.parse(saved.outcome).extraLessonIds;
  assert.equal((await readLessonV2(db,learner,lessonId)).items.filter(item=>item.audio).length,2);
});

test('Terra API fixture and Queue delivery replay save a Deutsch lesson with four playable WAV files', async t => {
  const { raw, db, subject, learner, job, objects, env, voicesByText, run, counts } = await setupTerraFixture(t);
  await setAiControls(db,env,subject.id,{ttsEnabled:true},'admin');
  await run();
  const saved = await readJob(db, job.job_id);
  assert.equal(saved.status, 'succeeded', saved.error);
  assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(job.job_id).speech_calls, 12);
  assert.equal(saved.runner && JSON.parse(saved.runner).name, 'openai-staging');
  const steps = db.sqlite.prepare('SELECT title,listening FROM roadmap_steps WHERE subject_id=? ORDER BY ord').all(subject.id);
  assert.equal(steps.length, 6);
  assert.equal(steps[1].title, 'Tage im Überblick');
  assert.deepEqual(steps.map(step => step.listening), [0, 0, 1, 0, 0, 1]);
  const [lessonId] = JSON.parse(saved.outcome).extraLessonIds;
  const lesson = await readLessonV2(db, learner, lessonId);
  const listening = lesson.items.filter(item => item.audio);
  assert.equal(listening.length, 2);
  assert.equal(objects.size, 4);
  assert.equal(voicesByText.size, 6);
  for (const [index, line] of raw.explorations[0].lesson.items.filter(item => item.audio).flatMap(item => item.audio.lines).entries()) {
    assert.deepEqual(voicesByText.get(line.text), line.speaker === 'a' ? ['marin', 'cedar'] : ['cedar', 'marin'], 'turn ' + index);
  }
  for (const item of listening) {
    assert.notEqual(item.audio.src.f, item.audio.src.m);
    for (const src of Object.values(item.audio.src)) {
      const hash = src.split('/').at(-1);
      assert(pcmWavDurationMs(objects.get('audio/' + hash + '.wav').bytes) > 0);
      const response = await playAudio(db, env.UPLOADS, { id: learner },
        new Request('http://local.test' + src, { headers: { Range: 'bytes=0-1' } }), hash);
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('content-type'), 'audio/wav');
      assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [82, 73]);
    }
  }
  await run();
  assert.deepEqual(counts(), { terraCalls: 1, acks: 2 });
  assert.equal(objects.size, 4);
  assert.deepEqual(JSON.parse((await readJob(db, job.job_id)).outcome), JSON.parse(saved.outcome));
});

test('one whole-lesson submission grades all typed answers with both listening transcripts', async t => {
  const { raw, db, job, learner, run, assess } = await setupTerraFixture(t);
  await run();
  const [lessonId] = JSON.parse((await readJob(db, job.job_id)).outcome).extraLessonIds;
  const lesson = await readLessonV2(db, learner, lessonId);
  assert.equal(lesson.wholeLesson, true);
  const at = new Date();
  const answers = Object.fromEntries(raw.explorations[0].lesson.items.map(item => [item.id, { answer: item.solution }]));
  await saveDraft(db, learner, lessonId, { revision: 0, answers }, at);
  await assert.rejects(submitLesson(db, learner, lessonId, {
    clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: 'retrieval', itemIds: ['i1'],
  }, at), /nộp cả lượt/);
  const submission = await submitLesson(db, learner, lessonId, {
    clientSubmissionId: crypto.randomUUID(), draftRevision: 1, stage: null,
  }, at);
  const assessJob = await queueSubmission(db, {}, learner, submission.id, at);
  await assess(assessJob.id);
  const saved = await readJob(db, assessJob.id);
  assert.equal(saved.status, 'succeeded', saved.error);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM grades WHERE grader='ai'").get().n, 6);
});

test('Queue logs safe stages, codes and paths for the L4 failure modes', async t => {
  const secret = 'do-not-log-provider-or-storage-detail';
  const contact = 'qa-private@example.test';
  const lessonPath = '/explorations/0/lesson';
  const audioPath = lessonPath + '/items/0/audio';
  const cases = [
    ['lesson validation', { mutate: lesson => { lesson.items[0].audio.rate = 1; } },
      { event: 'audio_validation_error', stage: 'lesson_validation',
        issues: [{ code: 'difficulty_limit', path: audioPath + '/rate' }] }],
    ['content privacy', { mutate: lesson => { lesson.items[0].audio.lines[0].text = contact; } },
      { event: 'audio_error', stage: 'lesson_validation', code: 'privacy', path: audioPath + '/lines' }],
    ['Speech HTTP response', { speech: () => Response.json({ error: { message: secret } }, { status: 429 }) },
      { event: 'audio_error', stage: 'speech_api', code: 'realtime_speech_failed', httpStatus: 429,
        path: audioPath + '/lines/0/text', variant: 'f' }],
    ['Speech transport', { speech: () => { throw Error(secret); } },
      { event: 'audio_error', stage: 'speech_api', code: 'realtime_speech_failed',
        path: audioPath + '/lines/0/text', variant: 'f' }],
    ['invalid Realtime upgrade', { speech: () => new Response(null, { status: 200 }) },
      { event: 'audio_error', stage: 'speech_api', code: 'realtime_speech_failed',
        path: audioPath + '/lines/0/text', variant: 'f' }],
    ['R2 put', { put: () => { throw Error(secret); } },
      { event: 'audio_error', stage: 'r2', code: 'r2_put_failed', httpStatus: 503, path: audioPath, variant: 'f' }],
    ['R2 head', { put: () => null, head: () => { throw Error(secret); } },
      { event: 'audio_error', stage: 'r2', code: 'r2_head_failed', httpStatus: 503, path: audioPath, variant: 'f' }],
    ['R2 confirmation', { put: () => null },
      { event: 'audio_error', stage: 'r2', code: 'r2_object_unconfirmed', httpStatus: 503, path: audioPath, variant: 'f' }],
  ];
  for (const [name, options, expected] of cases) await t.test(name, async t => {
    const captured = [];
    t.mock.method(console, 'warn', line => captured.push(JSON.parse(line)));
    t.mock.method(console, 'info', line => captured.push(JSON.parse(line)));
    const delays = [];
    const { raw, db, job, objects, run } = await setupTerraFixture(t, { ...options, retry: entry => delays.push(entry.delaySeconds) });
    await run();
    assert(captured.some(entry => entry.component === 'openai-queue-tts' &&
      entry.jobId === job.job_id && entry.leaseCount === 1 &&
      Object.entries(expected).every(([key, value]) => {
        // The two Speech requests run concurrently; either line can fail first.
        if (key === 'path' && typeof value === 'string' && value.endsWith('/lines/0/text'))
          return entry.path === value || entry.path === value.replace('/lines/0/text', '/lines/1/text');
        return JSON.stringify(entry[key]) === JSON.stringify(value);
      })),
    JSON.stringify(captured));
    const canRetry = false;
    assert.equal(captured.some(entry => entry.event === 'queue_failed'), !canRetry);
    assert.deepEqual(delays, canRetry ? [30] : []);
    const serialized = JSON.stringify(captured);
    for (const privateValue of [secret, contact, 'fixture-key', raw.explorations[0].lesson.items[0].audio.lines[0].text])
      assert(!serialized.includes(privateValue));
    assert.equal((await readJob(db, job.job_id)).status, canRetry ? 'queued' : 'failed');
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n, 0);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM audio_assets').get().n, 0);
    assert.equal(objects.size, 0);
  });
});

test('two repair calls in one delivery exhaust the job and further deliveries make no calls', async t=>{
  const {db,job,run,counts}=await setupTerraFixture(t,{mutate:lesson=>{lesson.items[0].audio.rate=1;},retry:()=>{}});
  await run();
  assert.equal(counts().terraCalls,2);
  const row=db.sqlite.prepare('SELECT status,openai_calls,error FROM ai_jobs WHERE id=?').get(job.job_id);
  assert.equal(row.status,'failed');assert.equal(row.openai_calls,2);assert.match(row.error,/2 lần/);
  await run();await run();assert.equal(counts().terraCalls,2);
});


test('Queue never calls the model or Speech while OpenAI is globally off', async t => {
  const {db,env,job,objects,run,counts}=await setupTerraFixture(t);
  env.OPENAI_ENABLED='false';
  await run();
  assert.deepEqual(counts(),{terraCalls:0,acks:1});
  assert.equal(objects.size,0);
  assert.equal((await readJob(db,job.job_id)).status,'queued');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM ai_speech_calls').get().n,0);
});

test('Queue rechecks the global switch between model output and Speech', async t => {
  const {db,env,job,objects,run,counts}=await setupTerraFixture(t, {
    mutate() { env.OPENAI_ENABLED='false'; },
  });
  await run();
  assert.equal(counts().terraCalls,1);
  assert.equal(objects.size,0);
  assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(job.job_id).speech_calls,0);
});

function speechLease(db,jobId) {
  const hash = 'fixture-lease-hash';
  db.sqlite.prepare(`UPDATE ai_jobs SET status='leased',lease_token_sha256=?,lease_expires_at='2099-01-01',
    context_snapshot='{"contract":"plan-context/1","speechSourceVersion":null}' WHERE id=?`).run(hash,jobId);
  return hash;
}

for (const change of ['scope','knowledge version','lease token','lease expiry']) {
  test('Queue Speech reservation rejects a changed '+change+' after the writer response',async t=>{
    const {db,subject,job,objects,run,counts,voicesByText} = await setupTerraFixture(t,{retry:()=>{}});
    const batch = db.batch;
    let injected = false;
    t.mock.method(db,'batch',statements=>{
      if (!injected && statements[0]?.sql.includes('UPDATE ai_jobs SET speech_calls=')) {
        injected = true;
        if (change==='scope') db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject.id);
        else if (change==='knowledge version') db.sqlite.exec(`INSERT INTO knowledge_versions(seq,id,status,created_by,reason,created_at)
          VALUES(1,'fixture-activation','active','fixture','fixture','t')`);
        else if (change==='lease token') db.sqlite.prepare("UPDATE ai_jobs SET lease_token_sha256='different-token' WHERE id=?").run(job.job_id);
        else db.sqlite.prepare("UPDATE ai_jobs SET lease_expires_at='2000-01-01' WHERE id=?").run(job.job_id);
      }
      return batch(statements);
    });
    await run();
    assert.equal(injected,true);
    assert.equal(counts().terraCalls,1);
    assert.equal(voicesByText.size,0);
    assert.equal(objects.size,0);
    assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(job.job_id).speech_calls,0);
    assert.equal(db.sqlite.prepare('SELECT coalesce(sum(openai_calls),0) n FROM ai_speech_calls').get().n,0);
  });
}

test('the per-notebook TTS switch is rechecked before spending a Speech call', async t => {
  const {db,env,subject,job}=await setupTerraFixture(t);
  const leaseHash = speechLease(db,job.job_id);
  await setAiControls(db,env,subject.id,{ttsEnabled:false},'admin');
  const audio={lang:'de-DE',rate:0.8,lines:[{speaker:'a',text:'Guten Tag'}]};
  await assert.rejects(speech(audio,audio.lines[0],OPENAI_VOICE_PREFIX+'marin','fake',async()=>assert.fail('TTS is off'),
    AbortSignal.timeout(1000),{path:'/fixture',variant:'f'},db,job.job_id,12,leaseHash),error=>error.diagnostic?.code==='speech_job_limit');
  assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(job.job_id).speech_calls,0);
});

test('Speech permits at most two fetches for the same sentence and voice',async t=>{
  const {db,job}=await setupTerraFixture(t);
  const leaseHash = speechLease(db,job.job_id);
  let calls=0;const fetcher=async()=>{calls++;return new Response(null,{status:503});};
  const audio={lang:'de-DE',rate:0.8,lines:[{speaker:'a',text:'Guten Tag'}]};
  const call=(prefix=OPENAI_VOICE_PREFIX)=>speech(audio,audio.lines[0],prefix+'marin','fake',fetcher,AbortSignal.timeout(1000),{path:'/fixture',variant:'f'},db,job.job_id,12,leaseHash);
  await assert.rejects(call);await assert.rejects(() => call(OPENAI_REALTIME_VOICE_PREFIX));await assert.rejects(call);
  assert.equal(calls,2);assert.equal(db.sqlite.prepare('SELECT openai_calls FROM ai_speech_calls').get().openai_calls,2);
});

test('concurrent Speech turns reserve at most the job budget across deliveries', async t => {
  const { db, job } = await setupTerraFixture(t);
  const leaseHash = speechLease(db,job.job_id);
  let calls = 0;
  const fetcher = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 5)); return realtimeFixture(); };
  const call = index => {
    const audio = { lang: 'de-DE', rate: 0.8, lines: [{ speaker: 'a', text: 'Fixture ' + index }] };
    return speech(audio, audio.lines[0], OPENAI_VOICE_PREFIX + 'marin', 'fake', fetcher,
      AbortSignal.timeout(1000), { path: '/fixture', variant: 'f' }, db, job.job_id, 6, leaseHash);
  };
  const result = await Promise.allSettled(Array.from({ length: 20 }, (_, index) => call(index)));
  assert.equal(result.filter(entry => entry.status === 'fulfilled').length, 6);
  assert.equal(calls, 6);
  assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(job.job_id).speech_calls, 6);
  await assert.rejects(call(21), error => error.diagnostic?.code === 'speech_job_limit');
  assert.equal(calls, 6);
});

test('Queue stops Speech at a configured job limit without saving an incomplete lesson', async t => {
  const { db, env, job, run, objects } = await setupTerraFixture(t);
  env.OPENAI_SPEECH_MAX_PER_JOB = '1';
  await run();
  const row = db.sqlite.prepare('SELECT status,speech_calls,error FROM ai_jobs WHERE id=?').get(job.job_id);
  assert.equal(row.status, 'failed');
  assert.equal(row.speech_calls, 1);
  assert.match(row.error, /Chưa tạo được âm thanh/);
  assert.equal(db.sqlite.prepare('SELECT sum(openai_calls) n FROM ai_speech_calls').get().n, 1);
  assert.equal(objects.size, 0);
  await run();
  assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(job.job_id).speech_calls, 1);
});

test('Speech job limit defaults to 12 and rejects invalid configuration', async () => {
  const { speechJobLimit } = await import('../build/openai-tts.ts');
  assert.equal(speechJobLimit(undefined), 12);
  assert.equal(speechJobLimit('6'), 6);
  for (const invalid of ['', '0', '-1', '1.5', 'abc', 'Infinity']) assert.throws(() => speechJobLimit(invalid));
});

test('concurrent attempts for the same sentence keep the per-file limit', async t => {
  const { db, job } = await setupTerraFixture(t);
  const leaseHash = speechLease(db,job.job_id);
  const audio = { lang: 'de-DE', rate: 0.8, lines: [{ speaker: 'a', text: 'Guten Tag' }] };
  let calls = 0;
  const fetcher = async () => { calls++; return realtimeFixture(); };
  const call = () => speech(audio, audio.lines[0], OPENAI_VOICE_PREFIX + 'marin', 'fake', fetcher,
    AbortSignal.timeout(1000), { path: '/fixture', variant: 'f' }, db, job.job_id, 12, leaseHash);
  const result = await Promise.allSettled(Array.from({ length: 10 }, call));
  assert.equal(result.filter(entry => entry.status === 'fulfilled').length, 2);
  assert.equal(calls, 2);
  assert.equal(db.sqlite.prepare('SELECT openai_calls FROM ai_speech_calls').get().openai_calls, 2);
});

test('R2 head failure after audio upload fails the same job and does not retry OpenAI', async t => {
  const { db, job, run, counts, objects } = await setupTerraFixture(t, {
    head: () => { throw Error('private R2 failure'); }, retry: () => assert.fail('must not retry'),
  });
  await run();
  const row = db.sqlite.prepare('SELECT status,error,openai_calls,speech_calls FROM ai_jobs WHERE id=?').get(job.job_id);
  assert.equal(row.status, 'failed');
  assert.match(row.error, /Không hoàn tất/);
  assert.equal(row.openai_calls, 1);
  assert.equal(row.speech_calls, 12);
  assert.equal(objects.size, 4);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n, 0);
  await run();
  assert.equal(counts().terraCalls, 1);
});

test('a committed result survives a lost D1 response after audio upload', async t => {
  const { db, job, run, counts } = await setupTerraFixture(t);
  const batch = db.batch.bind(db);
  let lost = false;
  db.batch = async statements => {
    const result = await batch(statements);
    if (!lost && statements.some(statement => statement.sql.includes("SET status='succeeded'"))) {
      lost = true;
      throw Error('response lost after commit');
    }
    return result;
  };
  await run();
  const row = db.sqlite.prepare('SELECT status,outcome FROM ai_jobs WHERE id=?').get(job.job_id);
  assert.equal(lost, true);
  assert.equal(row.status, 'succeeded');
  assert.equal(JSON.parse(row.outcome).extraLessonIds.length, 1);
  assert.equal(counts().terraCalls, 1);
});

test('scheduled sweep fails only expired exhausted OpenAI leases', async t => {
  const { db, job } = await setupTerraFixture(t);
  const { failExpiredOpenAiJobs } = await import('../build/openai-queue.ts');
  db.sqlite.prepare("UPDATE ai_jobs SET status='leased',lease_client_id='openai-staging',lease_token_sha256='old',lease_expires_at='2026-11-17T00:00:00.000Z',openai_calls=2 WHERE id=?").run(job.job_id);
  await failExpiredOpenAiJobs(db, new Date('2026-11-17T01:00:00.000Z'));
  const row = db.sqlite.prepare('SELECT status,error,lease_token_sha256 FROM ai_jobs WHERE id=?').get(job.job_id);
  assert.equal(row.status, 'failed');
  assert.match(row.error, /Không hoàn tất/);
  assert.equal(row.lease_token_sha256, null);
});

test('normal lease maintenance fails exhausted OpenAI lease before requeue', async t => {
  const { db, job } = await setupTerraFixture(t);
  const { maintainJobs } = await import('../lib/ai-jobs/lease.ts');
  db.sqlite.prepare("UPDATE ai_jobs SET status='leased',lease_client_id='openai-staging',lease_token_sha256='old',lease_expires_at='2026-11-17T00:00:00.000Z',expires_at='2026-11-18T00:00:00.000Z',openai_calls=2 WHERE id=?").run(job.job_id);
  await maintainJobs(db, new Date('2026-11-17T01:00:00.000Z'));
  const row = db.sqlite.prepare('SELECT status,error FROM ai_jobs WHERE id=?').get(job.job_id);
  assert.equal(row.status, 'failed');
  assert.match(row.error, /Không hoàn tất/);
});

test('existing ordinary listening extra uses the same quota and cached pair when revision 2 is enabled',async t=>{
  const {db,subject,raw,job,env,run,counts}=await setupTerraFixture(t,{
    managed:true,
    speech:()=>assert.fail('Cached fixture must skip synthesis'),
    put:()=>assert.fail('Cached fixture must skip upload'),
    head:async()=>({size:512}),
    mutate:lesson=>{
      for (const item of lesson.items) for (const criterion of item.rubric)
        criterion.description='Đối chiếu ý phù hợp với câu hỏi đã giao.';
    },
  });
  const put=db.sqlite.prepare(`INSERT INTO audio_assets
    (hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at) VALUES(?,?,?,?,1000,512,?,?,'t')`);
  for (const {audio} of raw.explorations[0].lesson.items.filter(item=>item.audio)) {
    for (const variant of ['f','m']) {
      const {hash,voices}=await audioVariant(audio,openAiGermanVoices['de-DE'],variant);
      put.run(hash,audio.lang,audio.rate,JSON.stringify(voices),'audio/'+hash+'.aac',job.job_id);
    }
  }
  const bytes=new Uint8Array(512).fill(10);
  db.sqlite.prepare('INSERT INTO audio_asset_digests SELECT hash,? FROM audio_assets')
    .run(createHash('sha256').update(bytes).digest('hex'));
  env.UPLOADS.get=async key=>({key,size:bytes.byteLength,arrayBuffer:async()=>bytes.buffer});
  await setAiControls(db,env,subject.id,{ttsEnabled:true},'admin');
  await run();
  assert.deepEqual(counts(),{terraCalls:1,acks:1});
  const saved=await readJob(db,job.job_id);
  assert.equal(saved.status,'succeeded',saved.error);
  assert.equal(saved.speech_calls,0);
  assert.equal(JSON.parse(saved.context_snapshot).managedEngineListening.scope,'extra');
  assert.deepEqual(JSON.parse(saved.context_snapshot).adaptive.listening,{min:2,max:3});
  const issued=db.sqlite.prepare('SELECT slot,payload FROM learning_lessons WHERE origin_job_id=?').get(job.job_id);
  assert.equal(issued.slot,'extra');
  const payload=JSON.parse(issued.payload);
  assert.equal(payload.listeningRevision,1);
  assert.deepEqual(payload.items.filter(item=>item.audio).map(item=>item.audio.lines),
    raw.explorations[0].lesson.items.filter(item=>item.audio).map(item=>item.audio.lines));
});
