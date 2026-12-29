import {inspectScopedRetirement,rehearseScopedRetirement} from '../lib/audio/scoped-retirement.ts';
import {claimScopedAudioWrite} from '../lib/audio/scoped-write-claim.ts';
import {createBackup,backupForUiDownload} from '../lib/backup-store.ts';
import {buildRestoreSql} from '../lib/backup-contract.mjs';
import {canonical} from '../lib/ai-jobs/context/common.ts';
import {uploadPlanAudio} from '../lib/ai/upload-plan-audio.mjs';
import {audioObjectKey,lessonAudioVariant,plannedAudioLessonId} from '../lib/audio/lesson-key.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyResult } from '../lib/ai-jobs/result.ts';
import { enqueue } from '../lib/ai-jobs/queue.ts';
import { leaseJobs, leasedJob } from '../lib/ai-jobs/lease.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { resolveLessonAudio } from '../lib/audio/lesson.ts';
import { playAudio } from '../lib/audio/playback.ts';
import { MAX_PCM_WAV_BYTES, pcmWav } from '../lib/audio/wav.ts';
import { openAiLanguageVoices, openAiRealtimeLanguageVoices } from '../lib/audio/openai-voices.ts';
import { uploadAudio, MAX_AUDIO_BYTES } from '../lib/audio/upload.ts';
import { readLessonV2 } from '../lib/lesson-v2/store.ts';
import { validateLessonPackage } from '../lib/lesson-v2/validate.ts';
import { fakeResult } from '../scripts/fake-runner.mjs';
import { memoryDb } from './d1-adapter.mjs';

const now = new Date('2026-11-15T10:00:00Z');
const learnerId = 'demo-audio-owner';
const subject = 'sub_aaaaaaaaaaaaaaaaaaaa';
const lang = 'de-DE';
const pair = { f: 'Anna (German (Germany))', m: 'Reed (German (Germany))' };
const audio = { lang, rate: 0.8, maxPlays: 3, transcript: 'never', lines: [{ speaker: 'a', text: 'Guten Morgen.' }] };
const fixture = variant => readFileSync(new URL('./fixtures/audio/de-DE-' + variant + '.m4a', import.meta.url));
const lesson = JSON.parse(readFileSync(new URL('../fixtures/lessons/deutsch-modalverb.json', import.meta.url)));
const client = { id: 'test-tts', scopes: ['jobs:plan'], purposes: ['daily'], triggers: ['scheduled'], learnerIds: [learnerId] };

async function setup(t, voices = pair, managed = false, scoped=false) {
  const db = memoryDb(scoped ? {through:'0111'} : managed ? {through:'0102'} : undefined);
  t.after(() => db.sqlite.close());
  db.sqlite.exec(`INSERT INTO user(id,name,email,email_verified,created_at,updated_at,role,status)
    VALUES ('${learnerId}','Demo','a@test.invalid',1,1,1,'learner','active'),
           ('other','Other','b@test.invalid',1,1,1,'learner','active');
    INSERT INTO learner_settings(user_id,daily_target_minutes,role,updated) VALUES ('${learnerId}',120,'adult','now');
    INSERT INTO subjects(id,learner_id,title,template,status,ai_enabled,goal,level,created_by,created_at,updated_at,legacy_track)
    VALUES ('${subject}','${learnerId}','Deutsch','skill','active',1,'Modalverben','A2','${learnerId}','now','now','Deutsch');`);
  await enqueue(db, {}, { learnerId, kind: 'plan', purpose: 'daily' }, now);
  const [lease] = await leaseJobs(db, client, {
    kinds: ['plan'], max: 1, capabilities: ['lesson-v3', 'tts',...(scoped?['lesson-audio-key-v1']:[])], ttsVoices: { [lang]: voices },
    runner: { name: 'test', version: '1', model: 'none' },
  }, 'test', now,scoped?{LH_AUDIO_LESSON_KEYS:'1'}:{});
  const verify = (token = lease.leaseToken) => leasedJob(db, client, lease.jobId, token, now);
  const job = await verify();
  const context = JSON.parse(job.context_snapshot);
  assert.deepEqual(context.tts, { languages: [lang], voices: { [lang]: voices } });
  const objects = new Map();
  const bucket = {
    async put(key, bytes, options) {
      assert.equal(options.onlyIf.etagDoesNotMatch, '*');
      if (objects.has(key)) return null;
      const object = { key, version: crypto.randomUUID(), bytes, size: bytes.byteLength, customMetadata: options.customMetadata };
      objects.set(key, object);
      return object;
    },
    async head(key) { return objects.get(key) ?? null; },
    async get(key, { range } = {}) {
      const object = objects.get(key);
      if (!object) return null;
      return { ...object, body: range ? object.bytes.slice(range.offset, range.offset + range.length) : object.bytes,
        async arrayBuffer() { return object.bytes; } };
    },
  };
  async function put(variant, { bytes = fixture(variant), hash, mime = 'audio/mp4', token, internal = false } = {}) {
    const expected = (await audioVariant(audio, voices, variant)).hash;
    const req = new Request('https://test.invalid/audio', { method: 'PUT', body: bytes, headers: {
      'Content-Type': mime, 'X-Audio-Spec': Buffer.from(JSON.stringify({ audio, variant })).toString('base64'),
    } });
    const activeJob = await verify(token);
    if (managed) activeJob.context_snapshot = JSON.stringify({...context,managedEngineListening:true});
    return uploadAudio(db, bucket, req, activeJob, hash ?? expected, verify, now, internal);
  }
  return { db, lease, context, bucket, objects, put, verify };
}

test('managed uploads receipt admitted bytes and reject a same-size destination collision',async t=>{
  const voices=openAiRealtimeLanguageVoices[lang];
  const {db,put,objects}=await setup(t,voices,true);
  const bytes=pcmWav([new Uint8Array(4800)]);
  const options={bytes,mime:'audio/wav',internal:true};
  const {hash}=await put('f',options);
  assert.equal(db.sqlite.prepare('SELECT byte_sha256 FROM audio_asset_digests WHERE hash=?').get(hash).byte_sha256,
    createHash('sha256').update(new Uint8Array(bytes)).digest('hex'));
  assert.equal((await put('f',options)).hash,hash);
  const otherHash=(await audioVariant(audio,voices,'m')).hash;
  const key='audio/'+otherHash+'.wav';
  objects.set(key,{key,size:bytes.byteLength,customMetadata:{durationMs:'100'},
    bytes:pcmWav([new Uint8Array(4800).fill(1)])});
  await assert.rejects(put('m',options),{code:'r2_object_unconfirmed'});
  assert.equal(db.sqlite.prepare('SELECT hash FROM audio_assets WHERE hash=?').get(otherHash),undefined);
  assert.equal(db.sqlite.prepare('SELECT hash FROM audio_asset_digests WHERE hash=?').get(otherHash),undefined);
});

test('PCM WAV requires internal authority, preserves old hashes and supports private range playback',async t=>{
  const voices=openAiRealtimeLanguageVoices[lang];
  const {db,put,context,objects,bucket,lease}=await setup(t,voices);
  const bytes=pcmWav([new Uint8Array(48_000*42)]);
  const wav={bytes,mime:'audio/wav'};
  await assert.rejects(put('f',wav),{status:415});
  await assert.rejects(put('f',{...wav,bytes:new Uint8Array(MAX_PCM_WAV_BYTES+2),internal:true}),{status:413});
  await assert.rejects(put('f',{...wav,bytes:fixture('f'),internal:true}),{status:415});
  const first=await put('f',{...wav,internal:true});
  assert.equal(first.durationMs,42000);
  assert.deepEqual(await put('f',{...wav,internal:true}),first);
  assert.notEqual(first.hash,(await audioVariant(audio,openAiLanguageVoices[lang],'f')).hash);
  await put('m',{...wav,internal:true});
  const draft=structuredClone(lesson);
  draft.items[0].audio=audio;
  const result=fakeResult(context,draft);
  const saved=await applyResult(db,client,lease.jobId,lease.leaseToken,result,false,now,undefined,bucket);
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal(objects.size,2);
  const request=new Request('http://local.test/audio',{headers:{Range:'bytes=0-3'}});
  const response=await playAudio(db,bucket,{id:learnerId},request,first.hash);
  assert.equal(response.status,206);
  assert.equal(response.headers.get('content-type'),'audio/wav');
  assert.equal(await response.text(),'RIFF');
  await assert.rejects(playAudio(db,bucket,{id:'other'},request,first.hash),{status:404});
});

test('audio upload requires a live plan lease, matching hash and a bounded M4A', async t => {
  const { db, put, objects } = await setup(t);
  await assert.rejects(put('f', { token: 'wrong' }), { status: 401 });
  await assert.rejects(put('f', { hash: 'a'.repeat(64) }), { status: 400 });
  await assert.rejects(put('f', { mime: 'text/plain' }), { status: 415 });
  await assert.rejects(put('f', { bytes: Buffer.from('not m4a') }), { status: 415 });
  await assert.rejects(put('f', { bytes: new Uint8Array(MAX_AUDIO_BYTES + 1) }), { status: 413 });
  const f = await put('f');
  const expected = createHash('sha256').update('de-DE|' + JSON.stringify([pair.f, pair.f]) + '|0.8|[["a","Guten Morgen."]]').digest('hex');
  assert.equal(f.hash, expected);
  assert.ok(f.durationMs > 0);
  const key = 'audio/' + f.hash + '.m4a';
  const original = objects.get(key);
  assert.deepEqual(await put('f'), f);
  assert.equal(objects.get(key), original);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM audio_assets').get().n, 1);
  db.sqlite.exec("UPDATE ai_jobs SET lease_expires_at='2000-01-01'");
  await assert.rejects(put('m'), { status: 410 });
});

test('plan drops audio items without both objects, then enforces the original item minimum', async t => {
  const { db, lease, context, bucket, objects, put } = await setup(t);
  const draft = structuredClone(lesson);
  draft.items[0].audio = audio;
  const result = fakeResult(context, draft);
  const f = await put('f');
  const filtered = await resolveLessonAudio(db, result.subjects[0].primaryLesson, context.tts, bucket);
  assert.equal(filtered.lesson.items.length, draft.items.length - 1);
  assert(!filtered.lesson.stages.some(stage => stage.itemIds.includes(draft.items[0].id)));
  assert.equal(validateLessonPackage(filtered.lesson, { aiSizes: true }).lesson, null);
  const rejected = await applyResult(db, client, lease.jobId, lease.leaseToken, result, true, now, undefined, bucket);
  assert.equal(rejected.status, 422);
  const m = await put('m');
  assert.notEqual(f.hash, m.hash);
  const key = 'audio/' + m.hash + '.m4a';
  const object = objects.get(key);
  objects.delete(key);
  assert.equal((await resolveLessonAudio(db, result.subjects[0].primaryLesson, context.tts, bucket)).assets.size, 0);
  objects.set(key, object);

  // Save the full lesson while dropping an additional item for which there are no assets.
  const extra = { ...draft.items[0], id: 'i9', prompt: 'Câu chỉ dùng để thử tệp thiếu.',
    audio: { ...audio, lines: [{ speaker: 'a', text: 'Bis später.' }] } };
  draft.items.push(extra);
  draft.stages.find(stage => stage.itemIds.includes(draft.items[0].id)).itemIds.push(extra.id);
  const saved = await applyResult(db, client, lease.jobId, lease.leaseToken, fakeResult(context, draft), false, now, undefined, bucket);
  assert.equal(saved.status, 200, JSON.stringify(saved));
  const id = saved.outcome.subjects[0].lessonIds[0];
  const view = await readLessonV2(db, learnerId, id);
  assert.equal(view.items.length, lesson.items.length);
  const urls = { f: '/api/audio/' + f.hash + '?lesson=' + id, m: '/api/audio/' + m.hash + '?lesson=' + id };
  assert.deepEqual(view.items.find(item => item.id === draft.items[0].id).audio, {
    lang, rate: 0.8, maxPlays: 3, transcript: 'never', durationMs: Math.max(f.durationMs, m.durationMs), src: urls,
  });
  const request = (headers, suffix = '') => new Request('https://test.invalid' + urls.f + suffix, { headers });
  const allowed = await playAudio(db, bucket, { id: learnerId }, request({ Range: 'bytes=0-15' }), f.hash);
  assert.equal(allowed.status, 206);
  assert.equal(allowed.headers.get('Content-Range'), 'bytes 0-15/' + fixture('f').length);
  assert.equal(allowed.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await allowed.arrayBuffer()), fixture('f').subarray(0, 16));
  const cached = request({ 'If-None-Match': allowed.headers.get('ETag') });
  assert.equal((await playAudio(db, bucket, { id: learnerId }, cached, f.hash)).status, 200);
  await assert.rejects(playAudio(db, bucket, { id: 'other' }, cached, f.hash), { status: 404 });
  assert.equal((await playAudio(db, bucket, { id: 'other' }, request({}, '&learner=' + learnerId), f.hash)).status, 404);
  assert.equal((await playAudio(db, bucket, { id: 'other', role: 'admin' }, request({}), f.hash)).status, 200);
  // Previously saved OpenAI WAV assets keep their original key and MIME type.
  const wav = pcmWav([new Uint8Array(4800)]);
  const wavKey = 'audio/' + f.hash + '.wav';
  objects.set(wavKey, { bytes: wav, size: wav.byteLength });
  db.sqlite.prepare('UPDATE audio_assets SET r2_key=?, bytes=? WHERE hash=?').run(wavKey, wav.byteLength, f.hash);
  const legacy = await playAudio(db, bucket, { id: learnerId }, request({ Range: 'bytes=0-3' }), f.hash);
  assert.equal(legacy.status, 206);
  assert.equal(legacy.headers.get('Content-Type'), 'audio/wav');
  assert.equal(Buffer.from(await legacy.arrayBuffer()).toString(), 'RIFF');
});


test('scoped runner uses the genuine frozen lease, playback, and no recreation of an already saved scoped version',async t=>{
  const {db,lease,context,bucket,objects,put,verify}=await setup(t,pair,false,true);
  assert.equal(context.audioLessonKeys,1);
  await assert.rejects(put('f'),{status:409});
  const draft=structuredClone(lesson);
  draft.items[0].audio=audio;
  const result=fakeResult(context,draft);
  const target={kind:'subject',subjectId:subject,slot:'primary'};
  const lessonId=await plannedAudioLessonId(lease.jobId,target);
  const hub={putBinary:async(_lease,hash,encodedBytes,spec)=>{
    const req=new Request('http://synthetic.test/audio',{method:'PUT',body:encodedBytes,headers:{
      'Content-Type':'audio/mp4','X-Audio-Spec':spec}});
    return uploadAudio(db,bucket,req,await verify(),hash,verify,now);
  }};
  let sent=0;
  const fetched=new Set();
  const render=async(_spec,voices)=>{sent++;return fixture(voices[0]===pair.f?'f':'m');};
  await uploadPlanAudio(hub,lease,context,result,render,fetched);
  await uploadPlanAudio(hub,lease,context,result,render,fetched);
  assert.equal(sent,2);
  assert.equal(objects.size,2);
  const f=(await lessonAudioVariant(lessonId,audio,pair,'f')).hash;
  assert.notEqual(f,(await audioVariant(audio,pair,'f')).hash);
  const key=audioObjectKey(f,'audio/mp4',lessonId);
  const object=objects.get(key);
  assert.ok(object);
  const encoded = Buffer.from(JSON.stringify({ audio, variant:'f',target })).toString('base64');
  assert.equal((await hub.putBinary(lease,f,fixture('f'),encoded)).hash,f);
  const outsider=Buffer.from(JSON.stringify({audio,variant:'f',target:{...target,subjectId:'outside'}})).toString('base64');
  await assert.rejects(hub.putBinary(lease,f,fixture('f'),outsider),{status:409});
  objects.delete(key);
  await assert.rejects(hub.putBinary(lease,f,fixture('f'),encoded),{code:'r2_object_unconfirmed'});
  assert.equal(objects.has(key),false);
  objects.set(key,object);
  const saved=await applyResult(db,client,lease.jobId,lease.leaseToken,result,false,now,undefined,bucket);
  assert.equal(saved.status,200,JSON.stringify(saved));
  assert.equal(saved.outcome.subjects[0].lessonIds[0],lessonId);
  assert.equal(db.sqlite.prepare("SELECT audio_hash_f FROM lesson_items WHERE lesson_id=? AND stimulus='audio'").get(lessonId).audio_hash_f,f);
  const response=await playAudio(db,bucket,{id:learnerId},new Request('http://synthetic.test/audio',{headers:{Range:'bytes=0-3'}}),f);
  assert.equal(response.status,206);
});


test('scoped submitted audio retires once through a key-only port, cannot be recreated, and trusted history recovers its grades',async t=>{
  const {db,lease,context,bucket,objects,verify}=await setup(t,pair,false,true);
  const draft=structuredClone(lesson);
  draft.items[0].audio=audio;
  const result=fakeResult(context,draft);
  const lessonId=await plannedAudioLessonId(lease.jobId,{kind:'subject',subjectId:subject,slot:'primary'});
  const render=async(_spec,voices)=>fixture(voices[0]===pair.f?'f':'m');
  await uploadPlanAudio({putBinary:async(_lease,hash,bytes,spec)=>uploadAudio(db,bucket,
    new Request('http://synthetic.test/audio',{method:'PUT',body:bytes,headers:{'Content-Type':'audio/mp4','X-Audio-Spec':spec}}),
    await verify(),hash,verify,now)},lease,context,result,render);
  assert.equal((await applyResult(db,client,lease.jobId,lease.leaseToken,result,false,now,undefined,bucket)).status,200);

  const stamp=now.toISOString(),graded=new Date(+now+60_000).toISOString();
  const after=new Date(+now+168*60*60*1000);
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=? WHERE id=?').run(graded,lessonId);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,graded_at)
    VALUES('fixture-s',?,?,'whole-lesson','fixture-submit','fixture','graded',?,?)`).run(learnerId,lessonId,stamp,graded);
  const audioItem=db.sqlite.prepare("SELECT item_id,audio_hash_f,audio_hash_m FROM lesson_items WHERE lesson_id=? AND stimulus='audio'").get(lessonId);
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,
      context,status,current_grade_id,day,created_at,stimulus)
      VALUES('fixture-attempt','fixture-s',?,?,?,?,'[]','recall',1,'synthetic','none','lesson','graded','fixture-grade',?,?,'audio')`)
    .run(learnerId,lessonId,audioItem.item_id,subject,stamp.slice(0,10),stamp);
  db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
    VALUES('fixture-grade','fixture-attempt','auto','partial',.5,'kept',?)`).run(graded);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES('fixture-skill',?,?,'synthetic','Synthetic','active','user',?,?)`).run(subject,learnerId,stamp,graded);
  db.sqlite.prepare(`INSERT INTO error_patterns(id,learner_id,subject_id,skill_id,label,label_norm,category,confidence,status,occurrences,days_seen,example_attempt_ids,first_seen_at,last_seen_at)
    VALUES('fixture-error',?,?,'fixture-skill','synthetic','synthetic','knowledge','confirmed','open',1,1,'["fixture-attempt"]',?,?)`).run(learnerId,subject,stamp,graded);
  const before=()=>[
    db.sqlite.prepare("SELECT * FROM grades WHERE id='fixture-grade'").get(),
    db.sqlite.prepare("SELECT * FROM error_patterns WHERE id='fixture-error'").get(),
  ];
  const previous=before();
  const {audio_hash_f:f,audio_hash_m:m}=audioItem;
  const proof={exactStoreVerified:true,effectiveWriterExclusive:true,custodyCopiesAbsent:true,historyRestoreVerified:true};
  let tail=Promise.resolve(),deletes=0;
  let changed, delayAbsenceOf;
  const checkpoints=new Map(), snapshots=new Map(), effects=new Map();
  const originalObjects=new Map(objects);
  const port={mode:'synthetic-only',exclusive(asyncOp){const turn=tail.then(asyncOp);tail=turn.catch(()=>{});return turn;},
    head:async key=>objects.get(key)??null,
    async protectBeforeDelete(row){
      const snapshot=await createBackup(db,learnerId,after);
      const snapHash=createHash('sha256').update(canonical(snapshot)).digest('hex');
      const cp={snapshotSha256:snapHash,hash:row.hash,objectVersion:row.object_version,
        evidenceHash:row.evidence_hash,dispatchedAt:row.dispatched_at};
      assert.equal(snapshot.tables.scoped_audio_retirements.find(r=>r.hash===row.hash).removed_at,null);
      snapshots.set(row.hash,snapshot);checkpoints.set(row.hash,cp);return cp;
    },
    readProtectedCheckpoint:async row=>checkpoints.get(row.hash)??null,
    async recordConfirmedAbsence(receipt){
      if(delayAbsenceOf===receipt.hash){delayAbsenceOf=undefined;return false;}
      effects.set(receipt.hash,receipt);return true;
    },
    delete:async key=>{
      assert([...checkpoints.keys()].some(hash=>snapshots.get(hash).tables.scoped_audio_retirements.some(r=>r.object_key===key)),
        'deletion never precedes a recoverable checkpoint');
      deletes++;objects.delete(key);throw Error('artificial lost delete reply after completion');
    }};
  assert.equal(await inspectScopedRetirement(db,f,new Date(+after-1)),null);
  const candidate=await inspectScopedRetirement(db,f,after);
  assert.ok(candidate);
  assert.equal(await rehearseScopedRetirement(db,port,{...proof,effectiveWriterExclusive:false},f,after),'held');
  assert.equal(deletes,0);
  const first=objects.get(candidate.object_key);
  changed={...first,version:'different-generation-same-bytes'};
  objects.set(candidate.object_key,changed);
  assert.equal(await rehearseScopedRetirement(db,port,proof,f,after),'held');
  assert.equal(objects.get(candidate.object_key),changed);
  objects.set(candidate.object_key,first);
  assert.deepEqual(await Promise.all([rehearseScopedRetirement(db,port,proof,f,after),
    rehearseScopedRetirement(db,port,proof,f,after)]),['removed','removed']);
  assert.equal(deletes,1);
  assert.equal(objects.has(candidate.object_key),false);
  assert.equal(await claimScopedAudioWrite(db,{hash:f,lessonId,jobId:lease.jobId,key:candidate.object_key,at:after}),false);
  await assert.rejects(playAudio(db,bucket,{id:learnerId},new Request('http://synthetic.test/audio'),f),{status:404});
  delayAbsenceOf=m;
  assert.equal(await rehearseScopedRetirement(db,port,proof,m,after),'uncertain');
  assert.equal(deletes,2);
  assert.equal(db.sqlite.prepare('SELECT removed_at FROM scoped_audio_retirements WHERE hash=?').get(m).removed_at,null);
  assert.equal(await rehearseScopedRetirement(db,port,proof,m,after),'removed');
  assert.equal(deletes,2);
  assert.deepEqual(before(),previous);

  // Restore from the protected checkpoint that existed *before* DELETE,
  // even when a crash prevents another backup. Only the exact separately
  // verified absence receipt may change that checkpoint's pending status.
  const beforeDelete=snapshots.get(f), proofF=effects.get(f);
  assert.throws(()=>buildRestoreSql(beforeDelete,{trustedHistorySnapshotSha256:proofF.snapshotSha256,
    trustedHistoryAbsences:[{...proofF,objectVersion:'different'}]}),/absence receipt/);
  const fromCheckpoint=memoryDb({through:'0111'});t.after(()=>fromCheckpoint.sqlite.close());
  fromCheckpoint.sqlite.exec(buildRestoreSql(beforeDelete,{trustedHistorySnapshotSha256:proofF.snapshotSha256,
    trustedHistoryAbsences:[proofF],readListeningAudio:key=>originalObjects.has(key)?new Uint8Array(originalObjects.get(key).bytes):undefined}));
  assert.equal(fromCheckpoint.sqlite.prepare('SELECT removed_at FROM scoped_audio_retirements WHERE hash=?').get(f).removed_at,
    proofF.observedAt);
  assert.equal(fromCheckpoint.sqlite.prepare("SELECT score FROM grades WHERE id='fixture-grade'").get().score,.5);
  const snapshot=await createBackup(db,learnerId,after);
  const digest=createHash('sha256').update(canonical(snapshot)).digest('hex');
  assert.deepEqual(backupForUiDownload(snapshot).tables.scoped_audio_retirements,[]);
  assert.throws(()=>buildRestoreSql(snapshot),/protected operator snapshot digest/);
  const restored=memoryDb({through:'0111'});t.after(()=>restored.sqlite.close());
  restored.sqlite.exec(buildRestoreSql(snapshot,{trustedHistorySnapshotSha256:digest}));
  assert.equal(restored.sqlite.prepare("SELECT score FROM grades WHERE id='fixture-grade'").get().score,.5);
  assert.equal(restored.sqlite.prepare("SELECT label FROM error_patterns WHERE id='fixture-error'").get().label,'synthetic');
  assert.equal(restored.sqlite.prepare('SELECT count(*) n FROM scoped_audio_retirements WHERE removed_at IS NOT NULL').get().n,2);
  await assert.rejects(playAudio(restored,bucket,{id:learnerId},new Request('http://synthetic.test/audio'),f),{status:404});
});
