import {assertPlaybackWindow,assertHistoryOnly} from './fixtures/verify-playback-window.mjs';
import {ensureScopedLongArchive} from '../lib/audio/scoped-long-custody.ts';
import {canonical} from '../lib/ai-jobs/context/common.ts';
import {runScopedR2Retirement} from '../lib/audio/scoped-retirement-r2.ts';
import {inspectScopedRetirement} from '../lib/audio/scoped-retirement.ts';
import {plannedAudioLessonId} from '../lib/audio/lesson-key.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { consumeOpenAi } from '../build/openai-queue.ts';
import { speech } from '../build/openai-tts.ts';
import { setAiControls } from '../lib/ai-controls.ts';
import { OPENAI_REALTIME_VOICE_PREFIX, OPENAI_VOICE_PREFIX, openAiGermanVoices, realtimeSynthesisPair } from '../lib/audio/openai-voices.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { playAudio } from '../lib/audio/playback.ts';
import { readLessonV2 } from '../lib/lesson-v2/store.ts';
import { pcmWav, pcmWavDurationMs } from '../lib/audio/wav.ts';
import { completeLesson, saveDraft } from '../lib/lesson-v2/actions.ts';
import { submitLesson } from '../lib/evidence/submit.ts';
import { queueSubmission } from './legacy-assessment-job.mjs';
import {dispatchLinkedAssessment,recoverAssessmentHandoff} from '../lib/ai-jobs/assessment-recovery.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { applyResult } from '../lib/ai-jobs/result.ts';
import { markExtendedListeningLease, measuredListeningAuthoring } from '../lib/audio/listening-authoring.ts';
import { systemPrompt } from '../lib/ai/job.mjs';
import { memoryDb } from './d1-adapter.mjs';
import { seedListeningRequest } from './listening-authoring-fixture.mjs';
import { previousProfileWeek } from '../lib/subjects/notebook-memory-evidence.ts';
import { adaptFromWeeklyPractice } from '../lib/ai-jobs/weekly-profile.ts';
import { createStoredBackup, nightlyCustodyStatus } from '../lib/backup-store.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';
import { audioSpec, legacyAudioSpec } from '../lib/contracts/lesson-package-v3.ts';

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
        assert([0.8,0.9,1].includes(event.session.audio.output.speed));
        return emit({ type: 'session.updated', session: event.session });
      }
      assert.equal(event.type, 'response.create');
      const { audio: { output: { voice } }, input } = event.response;
      const text = input[0].content[0].text;
      onTurn(text, voice);
      emit({ type: 'response.created', response: { id: 'response' } });
      emit({ type: 'response.output_audio.delta', ...stream, delta: voice==='marin' ? 'CAA=' : 'EAA=' });
      emit({ type: 'response.output_audio.done', ...stream });
      emit({ type: 'response.output_audio_transcript.done', ...stream, transcript: text });
      emit({ type: 'response.done', response: { id: 'response', status: 'completed' } });
    },
  }};
}

async function setupTerraFixture(t, { mutate, speech, put, head, retry, weeklyDate, managed = false, extended = false, through } = {}) {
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
  const db = memoryDb({through:through ?? (extended ? '0108' : managed ? '0102' : undefined)});
  t.after(() => db.sqlite.close());
  const { subject, learner, request } = await seedListeningRequest(db, { at: new Date() });
  db.sqlite.prepare("UPDATE roadmap_steps SET listening=1 WHERE id='time-2'").run();
  if (extended) {
    db.sqlite.prepare("UPDATE subjects SET limits=json_set(limits,'$.maxDifficulty',4) WHERE id=?").run(subject.id);
    db.sqlite.prepare("UPDATE roadmap_steps SET band=3 WHERE subject_id=?").run(subject.id);
  }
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
        assert.equal(options.httpMetadata.contentType, key.endsWith('.json') ? 'application/json' : 'audio/wav');
        if (objects.has(key)) return null;
        const body = typeof bytes === 'string' ? new TextEncoder().encode(bytes).buffer : bytes.slice(0);
        const object = { key, version:crypto.randomUUID(),bytes:body,size:body.byteLength,customMetadata:options.customMetadata };
        objects.set(key, object);
        return object;
      },
      async head(key) { return head ? head() : objects.get(key) ?? null; },
      async get(key, { range } = {}) {
        const object = objects.get(key);
        return object && {...object,arrayBuffer:async()=>object.bytes.slice(0),text:async()=>new TextDecoder().decode(object.bytes),
        body:new Response(range ? object.bytes.slice(range.offset,range.offset+range.length) : object.bytes).body};
      },
    },
  };
  let acks = 0;
  const batch = { messages: [{ body: { jobId: job.job_id }, ack: () => acks++, retry: retry ?? (() => assert.fail('Unexpected Queue retry')) }] };
  let terraCalls = 0;
  let assessCalls = 0;
  let transportFailure;
  let draftResult;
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
      const sealedAssess = body.text.format.type === 'json_schema' && body.input.startsWith('{');
      const context = sealedAssess ? JSON.parse(body.input) : JSON.parse(body.input.split('<context>\n')[1].split('\n</context>')[0]);
      assert.equal(body.model, 'gpt-6.2-sol');
      assert.equal(body.reasoning.effort, 'medium');
      if (body.text.format.type === 'json_schema') {
        assessCalls++;
        assert.equal(context.attempts.length, 6);
        const heard = context.attempts.filter(item => item.transcript);
        if (sealedAssess) assert.ok(context.issuedStimulus);
        else assert.deepEqual(heard.map(item => item.input), ['short', 'long']);
        assert.deepEqual(heard.map(item => item.transcript),draftResult.explorations[0].lesson.items.slice(0,2).map(item=>item.audio.lines));
        assert(context.attempts.every(item => item.rubric.length === 2 && item.solution && !item.autoGrade && !item.key));
        return Response.json({ status: 'completed', model: body.model, usage: { input_tokens: 100, output_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
            contract: 'assess-result/1', summary: 'Đã đối chiếu lời thoại và bài làm.',
            grades: context.attempts.map(item => ({
              attemptId: item.attemptId, result: 'correct', score: 1,
              rubricScores: item.rubric.map(entry => ({ criterion: entry.criterion, points: entry.points, max: entry.points,
                ...(sealedAssess && {quote:item.answer}) })),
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
      mutate?.(result.explorations[0].lesson,terraCalls);
      draftResult = result;
      return Response.json({
        status: 'completed', model: body.model, usage: { input_tokens: 100, output_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
        output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }],
      });
    }
    assert.fail('Unexpected OpenAI URL ' + url);
  };
  const recordTransport = (...args) => fetcher(...args).catch(error=>{
    transportFailure = error;
    throw error;
  });
  return { raw, db, subject, learner, job, objects, env, voicesByText,
    get draftResult() { return draftResult; },
    run: (consume = consumeOpenAi, bindings = env) => consume(batch, bindings, systemPrompt, fetcher),
    async assess(jobId, consume = consumeOpenAi) {
      await consume({ messages: [{ body: { jobId }, ack() {}, retry: () => assert.fail('Unexpected assessment retry') }] },
        env, systemPrompt, recordTransport);
      if (transportFailure) throw transportFailure;
      assert.equal(assessCalls, 1);
    }, counts: () => ({ terraCalls, acks }),
  };
}

function offlineBackupBucket() {
  const objects = new Map();
  return {
    objects,
    async put(key,value,options) {
      if (options.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value).slice();
      const object = {key,version:crypto.randomUUID(),size:bytes.byteLength,customMetadata:options.customMetadata,
        arrayBuffer:async()=>bytes.slice().buffer,text:async()=>new TextDecoder().decode(bytes)};
      objects.set(key,object);
      return object;
    },
    async get(key) { return objects.get(key) ?? null; },
    async list({prefix}) { return {objects:[...objects.values()].filter(object=>object.key.startsWith(prefix)),truncated:false}; },
    async delete() { assert.fail('No stored object should be removed'); },
  };
}

async function exactRollbackHandlers() {
  const file=process.env.LH_TEST_LISTENING_ROLLBACK;
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),process.env.LH_TEST_LISTENING_ROLLBACK_SHA256);
  const handlers=await import(pathToFileURL(file).href);
  assert.equal(handlers.measuredListeningAuthoring,false);
  return handlers;
}

async function extendedFixture(t, managed, options = {}) {
  const lines = [
    {speaker:'a',text:'Guten Morgen, ich habe eine Frage zum Ersatzbus. Mein Zug nach Lübeck fährt heute nicht direkt, weil an der Strecke gearbeitet wird. Auf der Anzeige steht, dass der erste Bus um neun Uhr abfährt. Ist die Haltestelle noch vor dem Haupteingang, oder muss ich zur anderen Seite des Bahnhofs gehen? Ich habe einen großen Koffer und möchte ungern die Treppe nehmen.'},
    {speaker:'b',text:'Der erste Bus fährt tatsächlich um neun Uhr. Gehen Sie durch den Seitenausgang auf der rechten Seite. Hinter der Apotheke sehen Sie ein blaues Schild mit der Aufschrift Ersatzverkehr. Wenn Sie den Aufzug am Ende der Halle nehmen, kommen Sie ohne Treppe dorthin. Planen Sie fünf Minuten für den Weg ein und zeigen Sie beim Einstieg einfach Ihre Zugfahrkarte.'},
  ];
  assert(lines.map(turn=>turn.text.length).reduce((a,b)=>a+b)>600);
  const evidence = await setupTerraFixture(t,{...options,managed,extended:true,mutate(lesson,call){
    lesson.items[0].audio.lines=lines;
    lesson.items[0].prompt='Mấy giờ xe trung chuyển đầu tiên rời ga?';
    lesson.items[0].solution='Um neun Uhr.';
    for (const item of lesson.items) {
      item.difficulty=2;
      for (const rubric of item.rubric) rubric.description='Dẫn thông tin đúng trong ngữ liệu đã giao.';
    }
    lesson.items[0].difficulty=4;
    lesson.items[0].audio.rate=1;
    lesson.items[1].audio.rate=.9;
    options.changeDraft?.(lesson,call);
  }});
  return Object.assign(evidence,{lines});
}

async function archiveExtendedFixture(evidence, backup = createStoredBackup) {
  const {db,env,learner} = evidence;
  const archive = offlineBackupBucket();
  const result = await backup(db,archive,{
    environment:'offline',deploymentId:'listening-demo',createdBy:learner,audioUploads:env.UPLOADS,
  });
  const recovery = [...archive.objects.values()].find(object=>object.key.includes('/protected-profile-recovery/'));
  const snapshot = JSON.parse(await recovery.text());
  const storedReceipt = await env.UPLOADS.get(recovery.customMetadata.listeningCustodyKey);
  assert.equal(storedReceipt.version,recovery.customMetadata.listeningCustodyVersion);
  const receipt = JSON.parse(await storedReceipt.text());
  const fullCopy = await archive.get(result.key);
  const download=JSON.parse(await fullCopy.text());
  assert.equal(download.downloadScope,'redacted-ui-download');
  assert.deepEqual(download.tables.listening_original_voices,[]);
  const audio = new Map();
  const archived = new Map();
  const destination = new Map();
  for (const voice of receipt.voices) {
    const copy=await env.UPLOADS.get(voice.archiveKey);
    const live=await env.UPLOADS.get(voice.object_key);
    assert.equal(copy.version,voice.archiveVersion);
    const bytes=Buffer.from(await copy.arrayBuffer());
    assert.equal(createHash('sha256').update(bytes).digest('hex'),voice.byte_sha256);
    assert.deepEqual(Buffer.from(await live.arrayBuffer()),bytes);
    destination.set(voice.object_key,{key:voice.object_key,version:live.version,bytes:Buffer.from(await live.arrayBuffer())});
    archived.set(voice.archiveKey,{key:voice.archiveKey,version:copy.version,bytes});
  }
  for (const [key,object] of evidence.objects) {
    if (!audio.has(key)) audio.set(key,Buffer.from(object.bytes));
  }
  const expected = {
    scope:'learning-hub-original-listening',environment:'offline',deploymentId:'listening-demo',
    backupId:result.backupId,exportedAt:result.createdAt,format:4,
    snapshotSha256:recovery.key.match(/-([a-f0-9]{64})\.json$/)[1],
  };
  return {snapshot,receipt,download,options:{listeningCustody:{receipt,expected,
    readArchivedVoice:key=>archived.get(key),readDestinationVoice:key=>destination.get(key)},
    readListeningAudio:key=>audio.get(key)}};
}

if (measuredListeningAuthoring) {
for (const managed of [false,true]) for (const fault of [
  'receipt-f','receipt-m','asset','digest','generation','trigger','create-only','lost-response',
]) test(`long Queue commit ${fault} managed=${managed}`,async t=>{
  const e=await extendedFixture(t,managed,{retry:()=>{}});
  const {db,env,job}=e;
  const batch=db.batch;
  let fired=false;
  db.batch=async statements=>{
    if (fired || !statements[0].sql.includes('UPDATE ai_jobs SET apply_token=?')) return batch(statements);
    fired=true;
    const row=db.sqlite.prepare('SELECT * FROM listening_original_voices WHERE voice_role=?').get(fault==='receipt-m'?'m':'f');
    if (fault.startsWith('receipt')) db.sqlite.prepare('DELETE FROM listening_original_voices WHERE hash=?').run(row.hash);
    if (fault==='asset') db.sqlite.prepare('UPDATE audio_assets SET duration_ms=duration_ms+1 WHERE hash=?').run(row.hash);
    if (fault==='digest') {
      // Simulate out-of-band corruption despite the independent freeze trigger.
      db.sqlite.exec('DROP TRIGGER audio_asset_digest_frozen');
      db.sqlite.prepare('UPDATE audio_asset_digests SET byte_sha256=? WHERE hash=?').run('0'.repeat(64),row.hash);
    }
    if (fault==='generation') {
      db.sqlite.prepare('INSERT OR REPLACE INTO listening_original_voices VALUES(?,?,?,?,?,?,?)')
        .run(row.hash,row.object_key,'changed',row.byte_sha256,row.bytes,row.voice_role,row.scope);
    }
    if (fault==='trigger') db.sqlite.exec(`CREATE TRIGGER fixture_loss AFTER INSERT ON lesson_items
      BEGIN DELETE FROM listening_original_voices WHERE voice_role='m'; END`);
    if (fault==='create-only') {
      const result=await env.UPLOADS.put(row.object_key,new Uint8Array(5),{
        onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'audio/wav'}});
      assert.equal(result,null);
      assert.equal((await env.UPLOADS.head(row.object_key)).version,row.object_version);
    }
    const result=await batch(statements);
    if (fault==='lost-response') throw Error('lost D1 response');
    return result;
  };
  await e.run();
  assert(fired);
  const saved=await readJob(db,job.job_id);
  const success=['create-only','lost-response'].includes(fault);
  assert.equal(saved.status==='succeeded',success);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,Number(success));
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_apply_guards').get().n,0);
  if (fault==='trigger') assert.equal(db.sqlite.prepare('SELECT count(*) n FROM listening_original_voices').get().n,2);
  if (success) {
    await e.run();
    const replay=await readJob(db,job.job_id);
    assert.equal(replay.result_hash,saved.result_hash);
    assert.equal(replay.outcome,saved.outcome);
    assert.equal(e.counts().terraCalls,1);
  }
});

test('oversized long draft is repaired before any Speech reservation',async t=>{
  const e=await extendedFixture(t,true,{changeDraft(lesson,call){
    if (call===1) lesson.items[0].audio.lines=['a','b','a'].map((speaker,i)=>({
      speaker,text:(i+' '+'Der Bus fährt heute um neun Uhr ab und hält hinter der Apotheke. '.repeat(12)).slice(0,595).trim(),
    }));
  }});
  await e.run();
  const saved=await readJob(e.db,e.job.job_id);
  assert.equal(saved.status,'succeeded');
  assert.equal(e.counts().terraCalls,2);
  assert.equal(saved.speech_calls,10);
});

for (const managed of [true,false]) test(`extended Listening issues two original voices and verifies archived restore (managed=${managed})`,async t=>{
  const evidence=await extendedFixture(t,managed);
  const {db,env,job,lines,objects,counts,voicesByText,learner,run,assess} = evidence;
  await run();
  const saved=await readJob(db,job.job_id);
  assert.equal(saved.status,'succeeded',JSON.stringify({error:saved.error,runner:saved.runner}));
  assert.equal(saved.speech_calls,10);
  assert.deepEqual(counts(),{terraCalls:1,acks:1});
  const [lessonId]=JSON.parse(saved.outcome).extraLessonIds;
  await run();
  assert.deepEqual(counts(),{terraCalls:1,acks:2});
  const payload=JSON.parse(db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE id=?').get(lessonId).payload);
  assert.deepEqual(payload.items[0].audio.lines,lines);
  for (const {text,speaker} of lines)
    assert.deepEqual(voicesByText.get(text),speaker==='a'?['marin','cedar']:['cedar','marin']);
  const original=db.sqlite.prepare('SELECT * FROM listening_original_voices ORDER BY voice_role').all();
  assert.deepEqual(original.map(row=>row.voice_role),['f','m']);
  assert.equal(new Set(original.map(row=>row.byte_sha256)).size,2);
  for (const row of original) assert.equal(row.object_version,(await env.UPLOADS.get(row.object_key)).version);
  const view=await readLessonV2(db,learner,lessonId);
  assert(view.items[0].audio.src.f.endsWith('?original=1&lesson='+lessonId));
  const at=new Date();
  const answers=Object.fromEntries(payload.items.map(item=>[item.id,{answer:item.solution}]));
  await saveDraft(db,learner,lessonId,{revision:0,answers},at);
  const submission=await submitLesson(db,learner,lessonId,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:null},at);
  const assessJob=await queueSubmission(db,{},learner,submission.id,at);
  await assess(assessJob.id);
  const grades = db.sqlite.prepare('SELECT * FROM grades ORDER BY id').all();
  assert.deepEqual(grades.map(grade=>grade.score),[1,1,1,1,1,1]);
  const {snapshot,receipt,download,options}=await archiveExtendedFixture(evidence);
  assert.throws(()=>buildRestoreSql(download,options),/trusted Listening snapshot/);
  assert.throws(()=>buildRestoreSql(snapshot,{readListeningAudio:options.readListeningAudio}),/trusted snapshot digest/);
  const changed=structuredClone(snapshot);
  changed.tables.learning_lessons[0].payload='{}';
  assert.throws(()=>buildRestoreSql(changed,options),/trusted Listening snapshot/);
  const conflict=structuredClone(receipt);
  conflict.voices[0].object_version='substituted-generation';
  assert.throws(()=>buildRestoreSql(snapshot,{...options,listeningCustody:{...options.listeningCustody,receipt:conflict}}),/voice generation/);
  assert.throws(()=>buildRestoreSql(snapshot,{...options,listeningCustody:{...options.listeningCustody,
    readArchivedVoice:key=>({...options.listeningCustody.readArchivedVoice(key),version:'another-archive-generation'}),
  }}),/archive voice differs/);
  assert.throws(()=>buildRestoreSql(snapshot,{...options,listeningCustody:{...options.listeningCustody,
    readDestinationVoice:key=>({...options.listeningCustody.readDestinationVoice(key),version:'another-destination-generation'}),
  }}),/Standby Listening original generation/);
  assert.throws(()=>buildRestoreSql(snapshot,{...options,readListeningAudio:key=>
    key===original[0].object_key ? options.readListeningAudio(original[1].object_key) : options.readListeningAudio(key)}),
  /matching verified audio objects/);
  const rollback=process.env.LH_TEST_LISTENING_ROLLBACK ? await exactRollbackHandlers() : null;
  const restored=memoryDb({through:'0108'});
  t.after(()=>restored.sqlite.close());
  restored.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo','offline@example.test','learner','active',1)").run(learner);
  restored.sqlite.exec((rollback?.buildRestoreSql ?? buildRestoreSql)(snapshot,options));
  assert.equal(restored.sqlite.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.deepEqual(restored.sqlite.prepare('SELECT * FROM listening_original_voices ORDER BY voice_role').all(),original);
  assert.deepEqual(restored.sqlite.prepare('SELECT * FROM grades ORDER BY id').all(),grades);
  for (const row of original) {
    const path='https://fixture.invalid/api/audio/'+row.hash;
    const playback=rollback?.playAudio ?? playAudio;
    await assert.rejects(playback(restored,env.UPLOADS,{id:'other'},new Request(path),row.hash),{status:404});
    const played=await playback(restored,env.UPLOADS,{id:learner},new Request(path),row.hash);
    assert.equal(played.status,200);
    assert.equal(played.headers.get('Cache-Control'),'private, no-store');
    const range=await playback(restored,env.UPLOADS,{id:learner},new Request(path,{
      headers:{Range:'bytes=0-5','If-None-Match':'"'+row.hash+'"'}}),row.hash);
    assert.equal(range.status,206);
    assert.equal(range.headers.get('Cache-Control'),'private, no-store');
    assert.deepEqual(Buffer.from(await range.arrayBuffer()),options.readListeningAudio(row.object_key).subarray(0,6));
    assert.deepEqual(Buffer.from(await played.arrayBuffer()),options.readListeningAudio(row.object_key));
  }
  if (rollback) {
    await run(rollback.consumeOpenAi,{...env,DB:restored});
    assert.deepEqual(counts(),{terraCalls:1,acks:3});
    const replay=await rollback.readJob(restored,job.job_id);
    assert.equal(replay.result_hash,saved.result_hash);
    assert.equal(replay.outcome,saved.outcome);
    const next=await archiveExtendedFixture({...evidence,db:restored},rollback.createStoredBackup);
    assert.equal(next.options.listeningCustody.expected.deploymentId,'listening-demo');
    assert.doesNotThrow(()=>buildRestoreSql(next.snapshot,next.options));
  }
  const object=objects.get(original[0].object_key);
  object.version=crypto.randomUUID();
  await assert.rejects((rollback?.playAudio ?? playAudio)(restored,env.UPLOADS,{id:learner},
    new Request('https://fixture.invalid/api/audio/'+original[0].hash,{headers:{Range:'bytes=0-5'}}),original[0].hash),{status:404});
  for (const backup of new Set([createStoredBackup,rollback?.createStoredBackup].filter(Boolean))) {
    const archive=offlineBackupBucket();
    for (let i=0;i<30;i++) archive.objects.set('learning-hub/offline/protected-profile-recovery/'+i+'.json',{key:'learning-hub/offline/protected-profile-recovery/'+i+'.json'});
    const events=()=>db.sqlite.prepare('SELECT count(*) n FROM backup_events').get().n;
    const before=events();
    await assert.rejects(backup(db,archive,{environment:'offline',createdBy:'system:scheduled',backupId:'daily-2026-03-29',audioUploads:env.UPLOADS}),
      /custody incomplete.*snapshot saved/);
    assert.equal(events(),before);
    assert.equal(archive.objects.size,31);
    assert.deepEqual(await nightlyCustodyStatus(db,archive,'offline'),
      {lastIncompleteDay:'2026-03-29',lastRecordedDay:null,unresolved:true});
    const copy=[...archive.objects.values()].at(-1);
    assert.match(copy.key,/protected-profile-recovery\/incomplete\//);
    assert.equal(copy.customMetadata.listeningCustodyStatus,'incomplete');
    const incomplete=JSON.parse(await copy.text());
    assert.deepEqual(incomplete.tables.grades,snapshot.tables.grades);
    assert.deepEqual(incomplete.tables.attempts,snapshot.tables.attempts);
    assert.deepEqual(incomplete.tables.learning_lessons,snapshot.tables.learning_lessons);
    assert.throws(()=>buildRestoreSql(incomplete,options),/Incomplete Listening/);
  }
});

test('extended Listening keeps turn, metadata, budget and migration bounds',async t=>{
  const spec={lang:'de-DE',rate:1,maxPlays:2,transcript:'never'};
  const dialogue=(a,b)=>({...spec,lines:[{speaker:'a',text:'a'.repeat(a)},{speaker:'b',text:'b'.repeat(b)}]});
  assert(legacyAudioSpec.safeParse(dialogue(300,300)).success);
  assert(!legacyAudioSpec.safeParse(dialogue(300,301)).success);
  assert(audioSpec.safeParse(dialogue(600,1)).success);
  assert(!audioSpec.safeParse(dialogue(601,1)).success);
  assert(!audioSpec.safeParse({...spec,lines:Array(12).fill({speaker:'a',text:'漢'.repeat(600)})}).success);
  for (const [label,through,limit] of [['previous schema','0107','12'],['speech budget','0108','9']]) {
    await t.test(label,async t=>{
      const {db,env,job,objects,run}=await extendedFixture(t,true,{through});
      env.OPENAI_SPEECH_MAX_PER_JOB=limit;
      await run();
      const saved=await readJob(db,job.job_id);
      assert.equal(saved.status,'failed');
      assert.equal(saved.speech_calls,0);
      assert.equal(objects.size,0);
    });
  }
});

test('an existing WAV without an original receipt cannot enroll or publish',async t=>{
  const {db,job,objects,run,raw,lines}=await extendedFixture(t,false);
  const spec={...raw.explorations[0].lesson.items[0].audio,lines,rate:1};
  const {hash}=await audioVariant(spec,realtimeSynthesisPair(openAiGermanVoices['de-DE']),'f');
  const key=`audio/${hash}.wav`;
  const bytes=pcmWav([new Uint8Array([8,0]),new Uint8Array([16,0])]);
  objects.set(key,{key,bytes,size:bytes.byteLength,version:'unregistered-version'});
  await run();
  assert.equal((await readJob(db,job.job_id)).speech_calls,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM listening_original_voices').get().n,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,0);
  assert.equal(objects.get(key).version,'unregistered-version');
  assert.equal(objects.size,1);
});

test('an old, unmarked lease cannot submit a long draft',async t=>{
  const {db,job,subject,raw,lines,run,counts}=await extendedFixture(t,false);
  const client={id:'openai-staging',scopes:['jobs:plan'],purposes:['request'],triggers:['on_demand']};
  const [lease]=await leaseJobs(db,client,{
    jobId:job.job_id,kinds:['plan'],max:1,runner:{name:'older',version:'1',model:'fixture'},
    capabilities:['adaptive-plan','lesson-v3','roadmap-v2','tts','source-scope-v1'],ttsVoices:openAiGermanVoices,
  },'staging');
  assert(lease);
  const saved=await readJob(db,job.job_id);
  assert.equal(JSON.parse(saved.runner).listeningAuthoringRevision,undefined);
  const result=structuredClone(raw);
  result.contextHash=saved.context_hash;
  result.subjects[0].subjectId=subject.id;
  result.explorations[0].lesson.items[0].audio.lines=lines;
  await assert.rejects(applyResult(db,client,job.job_id,lease.leaseToken,result),{status:409});
  assert.equal((await readJob(db,job.job_id)).status,'leased');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons').get().n,0);
  if (process.env.LH_TEST_LISTENING_ROLLBACK) {
    const rollback=await exactRollbackHandlers();
    const old=await rollback.leasedJob(db,client,job.job_id,lease.leaseToken);
    await markExtendedListeningLease(db,old);
    await assert.rejects(rollback.leasedJob(db,client,job.job_id,lease.leaseToken),{status:409});
    const pending=await readJob(db,job.job_id);
    await run(rollback.consumeOpenAi);
    assert.deepEqual(counts(),{terraCalls:0,acks:1});
    assert.deepEqual(await readJob(db,job.job_id),pending);
  }
});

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
      const hash = new URL(src,'http://local.test').pathname.split('/').at(-1);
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


test('scoped native long Listening preserves exact Goal-independent versioned backup and restoration',async t=>{
  const e=await extendedFixture(t,false,{through:'0113'});
  const {db,env,job,objects}=e;
  env.LH_AUDIO_LESSON_KEYS='1';
  await e.run();
  const saved=await readJob(db,job.job_id);
  assert.equal(saved.status,'succeeded',saved.error);
  assert.equal(JSON.parse(saved.context_snapshot).audioLessonKeys,1);
  const id=db.sqlite.prepare('SELECT id FROM learning_lessons WHERE origin_job_id=?').get(job.job_id).id;
  assert.equal(id,await plannedAudioLessonId(job.job_id,{kind:'request',requestId:saved.ref_id}));
  assert.equal(objects.size,4);
  assert([...objects.keys()].every(key=>key.startsWith('audio/'+id+'/')));
  const {snapshot,receipt,options}=await archiveExtendedFixture(e);
  assert.equal(receipt.voices.length,2);
  assert.equal(snapshot.tables.scoped_long_audio_custody.length,2);
  assert(snapshot.tables.scoped_long_audio_custody.every(row=>row.archive_version&&row.confirmed_at));
  assert.equal(snapshot.tables.scoped_audio_versions.length,4);
  assert(snapshot.tables.scoped_audio_versions.every(voice=>voice.lesson_id===id&&voice.object_version));
  assert(receipt.voices.every(voice=>voice.object_key.startsWith('audio/'+id+'/')));
  assert.match(buildRestoreSql(snapshot,options),/INSERT/);
});

for(const managed of [false,true])test('future scoped long archive is one-use and both original and archive retire with protected recovery managed='+managed,async t=>{
  const e=await extendedFixture(t,managed,{through:'0113'});
  const {db,env,job,learner}=e;
  const {Miniflare}=await import('miniflare');
  const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'synthetic-long-retirement-only'},r2Buckets:{UPLOADS:'synthetic-long-uploads',BACKUPS:'synthetic-long-backups'},
    compatibilityDate:'2026-05-15'});
  t.after(()=>mf.dispose());
  const uploads=await mf.getR2Bucket('UPLOADS'), backups=await mf.getR2Bucket('BACKUPS');
  env.UPLOADS=uploads;env.LH_AUDIO_LESSON_KEYS='1';
  await e.run();
  const saved=await readJob(db,job.job_id);assert.equal(saved.status,'succeeded',saved.error);
  const [lessonId]=JSON.parse(saved.outcome).extraLessonIds;
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals WHERE lesson_id=?').get(lessonId).n,Number(managed));
  const payload=JSON.parse(db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE id=?').get(lessonId).payload);
  const at=new Date();
  const answers=Object.fromEntries(payload.items.map(item=>[item.id,{answer:item.solution}]));
  await saveDraft(db,learner,lessonId,{revision:0,answers},at);
  const submission=await submitLesson(db,learner,lessonId,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,stage:null},at);
  db.setSqlClock(at);
  await recoverAssessmentHandoff(db,{...env,AI_QUEUE:{send:async()=>{}}},at);
  const assessmentId=db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(submission.id).ai_job_id;
  assert(assessmentId);await e.assess(assessmentId);
  await completeLesson(db,learner,lessonId,true,(await readLessonV2(db,learner,lessonId)).updated,new Date(+at+60_000));
  const after=new Date(+at+168*60*60*1000+60_000);
  db.setSqlClock(after);await dispatchLinkedAssessment(db,{...env,AI_QUEUE:{send:async()=>assert.fail('finalized assessment must not dispatch')}});
  const gradeRows=db.sqlite.prepare('SELECT score,result FROM grades ORDER BY id').all();
  const errorAttempt=db.sqlite.prepare('SELECT id,subject_id,skill_ids FROM attempts WHERE lesson_id=? LIMIT 1').get(lessonId);
  db.sqlite.prepare(`INSERT INTO error_patterns(id,learner_id,subject_id,skill_id,label,label_norm,category,confidence,status,occurrences,days_seen,example_attempt_ids,first_seen_at,last_seen_at)
    VALUES('retirement-error',?,?,?,'Fixture error','fixture error','knowledge','confirmed','open',1,1,?,?,?)`).run(learner,errorAttempt.subject_id,
      JSON.parse(errorAttempt.skill_ids)[0],JSON.stringify([errorAttempt.id]),at.toISOString(),at.toISOString());
  const sourceUploadRows=db.sqlite.prepare('SELECT hash,object_key FROM scoped_audio_versions ORDER BY hash').all();
  const normalBackup=async database=>createStoredBackup(database,backups,{environment:'staging',deploymentId:'learning-hub-staging',
    createdBy:'fixture',audioUploads:uploads,now:after});
  const first=await normalBackup(db);
  const firstRecovery=(await backups.list({prefix:'learning-hub/staging/protected-profile-recovery/'})).objects[0];
  const protectedObject=await backups.get(firstRecovery.key);
  const snapshot=await protectedObject.json();
  const receipt=await (await uploads.get(protectedObject.customMetadata.listeningCustodyKey)).json();
  const copies=new Map(),live=new Map();
  for(const voice of receipt.voices){
    const archived=await uploads.get(voice.archiveKey),original=await uploads.get(voice.object_key);
    copies.set(archived.key,{key:archived.key,version:archived.version,bytes:new Uint8Array(await archived.arrayBuffer())});
    live.set(original.key,{key:original.key,version:original.version,bytes:new Uint8Array(await original.arrayBuffer())});
  }
  for(const row of sourceUploadRows){
    const object=await uploads.get(row.object_key);
    live.set(object.key,{key:object.key,version:object.version,bytes:new Uint8Array(await object.arrayBuffer())});
  }
  const options={listeningCustody:{expected:receipt.identity,receipt,readArchivedVoice:key=>copies.get(key),readDestinationVoice:key=>live.get(key)},
    readListeningAudio:key=>live.get(key)?.bytes};
  const sql=buildRestoreSql(snapshot,options);
  const workerd=await mf.getD1Database('DB');
  const definitions=db.sqlite.prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END,rowid").all();
  await workerd.batch(definitions.map(row=>workerd.prepare(row.sql)));
  const users=db.sqlite.prepare('SELECT * FROM user').all();
  for(const user of users){
    const keys=Object.keys(user);await workerd.prepare(`INSERT INTO user(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).bind(...keys.map(k=>user[k])).run();
  }
  await workerd.batch(sql.trim().split('\n').map(statement=>workerd.prepare(statement)));
  const allVoices=sourceUploadRows.map(row=>row.hash);
  assert.equal(allVoices.length,4,'a long dialogue and the accompanying short prompt, two voices each');
  await assertPlaybackWindow(workerd,uploads,learner,lessonId,allVoices,new Date(+at+168*60*60*1000));
  const witness=snapshot.tables.scoped_long_audio_custody;
  assert.equal(witness.length,2);
  assert.equal(await inspectScopedRetirement(workerd,witness[0].hash,after,false,false),null);
  assert.equal(await inspectScopedRetirement(workerd,witness[0].hash,new Date(+at+168*60*60*1000-1),false,true),null);
  assert(await inspectScopedRetirement(workerd,witness[0].hash,after,false,true),'exact long scope eligible: '+JSON.stringify({
    lesson:await workerd.prepare('SELECT completed_at FROM learning_lessons WHERE id=?').bind(lessonId).first(),
    submissions:(await workerd.prepare('SELECT status,created_at,graded_at FROM submissions WHERE lesson_id=?').bind(lessonId).all()).results,
    attempts:(await workerd.prepare('SELECT t.status,g.result,g.superseded_by FROM attempts t LEFT JOIN grades g ON g.id=t.current_grade_id WHERE t.lesson_id=?').bind(lessonId).all()).results,
    work:(await workerd.prepare('SELECT phase FROM assessment_work WHERE lesson_id=?').bind(lessonId).all()).results,
    seal:(await workerd.prepare('SELECT count(*) n FROM lesson_engine_seals WHERE lesson_id=?').bind(lessonId).first()).n,
    custody:(await workerd.prepare('SELECT count(*) n FROM scoped_long_audio_custody WHERE archive_version IS NOT NULL').first()).n,
  }));
  let lost=false,archivePuts=0;
  const deleted=new Map();
  const wrappedUploads={head:key=>uploads.head(key),get:key=>uploads.get(key),async put(key,body,opts){
    if(key.includes('/voices/'))archivePuts++;return uploads.put(key,body,opts);
  },async delete(key){
    const row=witness.find(voice=>voice.archive_key===key);
    if(row){
      const voice=snapshot.tables.listening_original_voices.find(v=>v.hash===row.hash);
      assert.equal(await ensureScopedLongArchive(workerd,wrappedUploads,voice,row.lesson_id,row.archive_key,after),null,
        'an archive backup racing the irreversible component claim cannot recreate it');
    }
    deleted.set(key,(deleted.get(key)??0)+1);await uploads.delete(key);
    if(key.includes('/voices/')&&!lost){lost=true;throw Error('artificial lost delete response');}
  }};
  let delay=true;
  const wrappedBackups={get:key=>backups.get(key),async put(key,body,opts){
    if(delay&&key.endsWith('/archive-absence.json')){delay=false;return null;}return backups.put(key,body,opts);
  }};
  const gate={policy:'new-scoped-ordinary-goal-and-managed-long/v3',environment:'staging',deploymentId:'learning-hub-staging',
    effectiveWriter:'verified',protectedRestore:'verified',copyCustody:'verified',verifiedAt:after.toISOString(),expiresAt:new Date(+after+86400000).toISOString()};
  const config={ENVIRONMENT:'staging',DEPLOYMENT_ID:'learning-hub-staging',DB:workerd,UPLOADS:wrappedUploads,BUCKET:wrappedBackups,
    LEARN_SCOPED_AUDIO_RETIREMENT:'1',LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION:JSON.stringify(gate)};
  const result=await runScopedR2Retirement(config,after,()=>after);
  assert(result.uncertain>=1,JSON.stringify(result));assert(lost);
  const reconciled=await runScopedR2Retirement(config,after,()=>after,true);
  assert(reconciled.removed>=1,JSON.stringify(reconciled));
  for(let turn=0;turn<3;turn++)await runScopedR2Retirement(config,after,()=>after);
  for(const voice of witness){assert.equal(await uploads.head(voice.original_key),null);assert.equal(await uploads.head(voice.archive_key),null);}
  assert.equal(deleted.get(witness[0].archive_key),1);assert.equal(deleted.get(witness[1].archive_key),1);
  assert([...deleted.values()].every(count=>count===1));
  assert.equal(archivePuts,0,'retirement checkpoint must not recreate archive waveform');
  // Recover at the final long deletion checkpoint, not only after another
  // nightly backup. Exact original+archive absence is required to overlay it.
  for(const voice of witness){
    const prefix='learning-hub/staging/audio-retirement-proof/v1/'+voice.hash+'/';
    const protectedSnapshot=await (await backups.get(prefix+'snapshot.json')).json();
    if(protectedSnapshot.tables.scoped_long_audio_custody.filter(row=>row.hash!==voice.hash&&row.original_absent_at&&row.archive_absent_at).length!==1)continue;
    const stage=await (await backups.get(prefix+'checkpoint.json')).json();
    const absence=await (await backups.get(prefix+'absence.json')).json();
    const priorReceipt=await (await uploads.get(stage.listeningReceipt.receiptKey)).json();
    const proof={trustedHistorySnapshotSha256:absence.snapshotSha256,trustedHistoryAbsences:[absence],
      listeningCustody:{receipt:priorReceipt,expected:priorReceipt.identity,readArchivedVoice:()=>undefined,readDestinationVoice:()=>undefined},
      readListeningAudio:key=>live.get(key)?.bytes};
    assert.throws(()=>buildRestoreSql(protectedSnapshot,{...proof,trustedHistoryAbsences:[{...absence,longCustody:{...absence.longCustody,archiveVersion:'wrong'}}]}),/both protected generations/);
    const recoverySql=buildRestoreSql(protectedSnapshot,proof);
    const checkpointRestore=memoryDb({through:'0113'});t.after(()=>checkpointRestore.sqlite.close());
    for(const user of users){const keys=Object.keys(user);checkpointRestore.sqlite.prepare(`INSERT INTO user(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...keys.map(k=>user[k]));}
    checkpointRestore.sqlite.exec(recoverySql);
    assert.deepEqual(checkpointRestore.sqlite.prepare('SELECT score,result FROM grades ORDER BY id').all(),gradeRows);
    assert.equal(checkpointRestore.sqlite.prepare("SELECT label FROM error_patterns WHERE id='retirement-error'").get().label,'Fixture error');
    assert.equal(checkpointRestore.sqlite.prepare('SELECT count(*) n FROM scoped_long_audio_custody WHERE original_absent_at IS NOT NULL AND archive_absent_at IS NOT NULL').get().n,2);
  }
  assert.equal((await workerd.prepare('SELECT count(*) n FROM scoped_long_audio_custody WHERE original_absent_at IS NOT NULL AND archive_absent_at IS NOT NULL').first()).n,2);
  // A later normal backup must work without resurrecting expired originals.
  const second=await normalBackup(workerd);
  assert(second.key!==first.key);
  const historical=await (await backups.get(second.key)).json();assert.equal(historical.downloadScope,'redacted-ui-download');
  const protectedRows=(await backups.list({prefix:'learning-hub/staging/protected-profile-recovery/'})).objects;
  const latest=protectedRows.find(obj=>obj.key.includes(second.backupId));
  const history=await (await backups.get(latest.key)).json();
  const restore=buildRestoreSql(history,{trustedHistorySnapshotSha256:createHash('sha256').update(canonical(history)).digest('hex')});
  const restored=memoryDb({through:'0113'});t.after(()=>restored.sqlite.close());
  for(const user of users){const keys=Object.keys(user);restored.sqlite.prepare(`INSERT INTO user(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...keys.map(k=>user[k]));}
  restored.sqlite.exec(restore);
  // A restored dispatch remains terminal even if the reader clock is back
  // before the synthetic completion. No original or archive can reappear.
  await assertHistoryOnly(restored,learner,lessonId,allVoices,at);
  await assertHistoryOnly(restored,learner,lessonId,allVoices,after,managed?{kind:'managed-long',sql:restore}:undefined);
  assert.deepEqual(restored.sqlite.prepare('SELECT score,result FROM grades ORDER BY id').all(),gradeRows);
  assert.equal(restored.sqlite.prepare("SELECT label FROM error_patterns WHERE id='retirement-error'").get().label,'Fixture error');
  assert.equal(restored.sqlite.prepare('SELECT count(*) n FROM scoped_long_audio_custody WHERE original_absent_at IS NOT NULL AND archive_absent_at IS NOT NULL').get().n,2);
});


test('unknown scoped long archive ACK holds exact voice without repeating copy and preserves another open voice',async t=>{
  const e=await extendedFixture(t,false,{through:'0113'});
  const {db,env,learner,objects}=e;env.LH_AUDIO_LESSON_KEYS='1';await e.run();
  const original=db.sqlite.prepare('SELECT * FROM listening_original_voices ORDER BY hash').all();
  const missingHash=original[0].hash;
  let dropped=false;const writes=new Map();
  const originalPut=env.UPLOADS.put;
  env.UPLOADS.put=async(key,bytes,opts)=>{
    const created=await originalPut(key,bytes,opts);
    if(key.includes('/voices/')){
      writes.set(key,(writes.get(key)??0)+1);
      if(key.endsWith('/'+missingHash+'.wav')&&!dropped){dropped=true;throw Error('artificial archive PUT acknowledgement loss');}
    }return created;
  };
  const recover=offlineBackupBucket();
  const backup=()=>createStoredBackup(db,recover,{environment:'offline',deploymentId:'listening-demo',createdBy:learner,audioUploads:env.UPLOADS});
  await assert.rejects(backup(),/custody incomplete/);await assert.rejects(backup(),/custody incomplete/);
  const claims=db.sqlite.prepare('SELECT * FROM scoped_long_audio_custody ORDER BY hash').all();
  assert.equal(claims.length,2);
  assert.equal(claims[0].archive_version,null);assert(claims[1].archive_version);
  assert.equal(writes.get(claims[0].archive_key),1);assert.equal(writes.get(claims[1].archive_key),1);
  assert(objects.has(claims[0].archive_key));assert(objects.has(claims[1].archive_key));
  const incomplete=[...recover.objects.values()].find(record=>record.key.includes('/incomplete/'));
  const protectedSnapshot=JSON.parse(await incomplete.text());
  assert.equal(protectedSnapshot.listeningCustodyStatus,'incomplete');
  assert.equal(protectedSnapshot.tables.scoped_long_audio_custody.length,2);
  assert.throws(()=>buildRestoreSql(protectedSnapshot),/Incomplete Listening custody/);
});
