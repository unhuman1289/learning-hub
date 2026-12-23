import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { memoryDb } from './d1-adapter.mjs';
import { createAudio } from '../lib/audio/create.ts';
import { uploadAudio } from '../lib/audio/upload.ts';
import { playAudio } from '../lib/audio/playback.ts';
import {audioObjectKey,lessonAudioVariant,plannedAudioLessonId} from '../lib/audio/lesson-key.mjs';
import { audioVariant } from '../lib/audio/hash.mjs';
import { openAiRealtimeLanguageVoices } from '../lib/audio/openai-voices.ts';
import { pcmWav } from '../lib/audio/wav.ts';
import { audioByteDigest } from '../lib/audio/content-receipt.ts';
import { captureListeningExport } from '../lib/audio/listening-export-custody.ts';
import { extendedListeningScope } from '../lib/audio/listening-original-voices.ts';

function memory() {
  const objects = new Map(), writes = [];
  function seed(key, value, options = {}) {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
    const object = { key, version: 'sample-'+objects.size, size: bytes.length, body: bytes,
      customMetadata: options.customMetadata, httpMetadata: options.httpMetadata,
      arrayBuffer: async () => bytes.slice().buffer, text: async () => new TextDecoder().decode(bytes) };
    objects.set(key,object);
    return object;
  }
  return { seed, writes, objects,
    async put(key,value,options) {
      writes.push({key,options,value});
      return objects.has(key) ? null : seed(key,value,options);
    },
    async head(key) { return objects.get(key) ?? null; },
    async get(key) { return objects.get(key) ?? null; },
  };
}

const sample = n => pcmWav([new Uint8Array(4800).fill(n)]);
const hash = 'a'.repeat(64);

test('all documented write sites use the common module, with the original entry points',()=>{
  const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
  for (const [file,kinds] of Object.entries({
    'audio/upload':['lesson'],
    'audio/listening-export-custody':['archiveVoice','archiveReceipt'],
    'qa/de-listen':['previewReservation','previewVoice'],
    'qa/goal-bank-render':['renderReservation','renderBundle'],
    'qa/goal-bank-publish':['publishReservation','publishVoice'],
  })) {
    const source=read('lib/'+file+'.ts');
    assert.doesNotMatch(source,/\.put\s*\(/);
    assert.equal(source.match(/createAudioObject\(/g).length,kinds.length);
    for (const kind of kinds) assert.ok(source.includes("kind: '"+kind+"'"));
  }
  for(const entry of ['build/openai-queue.ts','app/api/automation/v2/[...path]/route.ts'])
    assert.match(read(entry),/uploadAudio\(/);
  assert.match(read('lib/backup-store.ts'),/captureListeningExport\(/);
  assert.doesNotMatch(read('lib/audio/goal-listen-assets.ts'),/\.put\s*\(/);
  assert.equal(read('lib/audio/create.ts').match(/\.put\s*\(/g).length,1);
});

test('ordinary managed upload retains metadata and replays the submitted PCM bytes',async t=>{
  const db=memoryDb({through:'0108'}), bucket=memory();
  t.after(()=>db.sqlite.close());
  const audio={lang:'de-DE',lines:[{speaker:'a',text:'Heute ist Montag.'}],rate:0.8,maxPlays:3,transcript:'never'};
  const voices=openAiRealtimeLanguageVoices;
  const {hash}=await audioVariant(audio,voices[audio.lang],'f');
  const job={kind:'plan',id:'job',context_snapshot:JSON.stringify({subjects:[],managedEngineListening:true,
    tts:{languages:[audio.lang],voices}})};
  const bytes=sample(1);
  const request=new Request('https://demo.invalid/',{method:'POST',body:bytes,headers:{
    'Content-Type':'audio/wav','X-Audio-Spec':btoa(JSON.stringify({audio,variant:'f'})),
  }});
  let checks=0;
  const saved=await uploadAudio(db,bucket,request,job,hash,async()=>{checks++;},new Date(),true);
  assert.deepEqual(saved,{hash,durationMs:100});
  assert.equal(checks,2);
  assert.equal(bucket.writes.length,1);
  assert.deepEqual(bucket.writes[0].options,{onlyIf:{etagDoesNotMatch:'*'},
    httpMetadata:{contentType:'audio/wav'},customMetadata:{durationMs:'100'}});
  assert.equal(db.sqlite.prepare('SELECT byte_sha256 FROM audio_asset_digests').get().byte_sha256,await audioByteDigest(bytes));
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM listening_original_voices').get().n,0);
  db.sqlite.exec(`INSERT INTO subjects(id,learner_id,title,template,created_by,created_at,updated_at)
    VALUES('de','demo','Deutsch','skill','demo','now','now');
    INSERT INTO learning_lessons(id,user_id,payload,assigned_date,updated,subject_id,package_version)
    VALUES('one','demo','{}','2026-03-01','now','de','3')`);
  db.sqlite.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,
    skill_ids,difficulty,auto_gradable,prompt_hash,payload,created_at,stimulus,audio_hash_f)
    VALUES('one','i1','demo','de','guided','recall','short','[]',1,1,'demo',?,'now','audio',?)`)
    .run(JSON.stringify({audio}),hash);
  const replay=await playAudio(db,bucket,{id:'demo'},new Request('https://demo.invalid/?learner=demo'),hash);
  assert.equal(replay.status,200);
  assert.deepEqual(await replay.arrayBuffer(),bytes);
});

test('long listening snapshot captures two verified WAVs and the canonical export receipt',async()=>{
  const bucket=memory();
  const tables={audio_assets:[],audio_asset_digests:[],listening_original_voices:[],lesson_items:[
    {lesson_id:'demo',item_id:'i1',stimulus:'audio',audio_hash_f:hash,audio_hash_m:'b'.repeat(64),
      payload:JSON.stringify({audio:{lines:[{text:'a'.repeat(310)},{text:'b'.repeat(310)}]}})},
  ]};
  for (const [role,h,n] of [['f',hash,1],['m','b'.repeat(64),2]]) {
    const bytes=sample(n), key='audio/'+h+'.wav', digest=await audioByteDigest(bytes);
    const obj=bucket.seed(key,bytes);
    tables.audio_assets.push({hash:h,r2_key:key,bytes:obj.size,duration_ms:100});
    tables.audio_asset_digests.push({hash:h,byte_sha256:digest});
    tables.listening_original_voices.push({hash:h,object_key:key,object_version:obj.version,voice_role:role,
      bytes:obj.size,byte_sha256:digest,scope:extendedListeningScope});
  }
  const snapshot={format:4,deploymentId:'sample',backupId:'example',exportedAt:'2026-04-01T10:00:00.000Z',tables};
  const before=structuredClone(snapshot);
  const result=await captureListeningExport(snapshot,'demo',bucket);
  const record=JSON.parse(await bucket.objects.get(result.receiptKey).text());
  assert.deepEqual(record.voices.map(v=>v.voice_role),['f','m']);
  assert.equal(record.identity.snapshotSha256,result.snapshotSha256);
  assert.equal(bucket.writes.length,3);
  assert.deepEqual(bucket.writes.map(w=>w.options.httpMetadata.contentType),['audio/wav','audio/wav','application/json']);
  assert.ok(bucket.writes.every(w=>w.options.onlyIf.etagDoesNotMatch==='*'));
  assert.deepEqual(snapshot,before);
});

test('preview and Goal operations preserve marker bodies, digests and metadata',async()=>{
  const bucket=memory(), bytes=sample(2), digest=await audioByteDigest(bytes);
  const bundle=new TextEncoder().encode('{"variants":[]}'), sha=await audioByteDigest(bundle.buffer);
  const preview='qa/de-listen-v1/'+hash+'.wav';
  const inputs=[
    {kind:'previewReservation',key:preview+'.reserve'},
    {kind:'previewReservation',key:'qa/zh-listen-v1/m.reserve'},
    {kind:'previewVoice',key:preview,bytes,durationMs:100},
    {kind:'renderReservation'},
    {kind:'renderBundle',bytes:bundle,digest:sha,variants:4,responses:16},
    {kind:'publishReservation',digest:sha},
    {kind:'publishVoice',asset:{hash,r2Key:'audio/'+hash+'.wav',wav:Buffer.from(bytes),
      byteSha256:digest,contentType:'audio/wav'}},
  ];
  for (const input of inputs) assert.equal((await createAudio(bucket,input)).state,'created');
  const w=bucket.writes;
  assert.ok(w.every(row=>row.options.onlyIf.etagDoesNotMatch==='*'));
  assert.deepEqual(w.map(row=>row.key),[preview+'.reserve','qa/zh-listen-v1/m.reserve',preview,
    'qa/goal-listen-render-v1/reserved','qa/goal-listen-render-v1/bundle.json',
    'qa/goal-listen-publish-v1/reserved','audio/'+hash+'.wav']);
  assert.deepEqual([w[0].value,w[1].value,w[3].value,w[5].value],['1','1','1',sha]);
  assert.deepEqual(w[2].options.customMetadata,{durationMs:'100'});
  assert.deepEqual(w[4].options.customMetadata,{version:'goal-listen-render-v1',variants:'4',responses:'16'});
  assert.equal(w[4].options.sha256,sha);
  assert.equal(w[6].options.sha256,digest);
  assert.deepEqual(w[6].value,Buffer.from(bytes));
});


test('scoped create-only bytes are distinct across exact lesson IDs; playback rejects an unrelated pointer',async t=>{
  const db=memoryDb({through:'0111'}), bucket=memory();
  t.after(()=>db.sqlite.close());
  const audio={lang:'de-DE',lines:[{speaker:'a',text:'Heute ist Montag.'}],rate:0.8,maxPlays:3,transcript:'never'};
  const pair=openAiRealtimeLanguageVoices[audio.lang], bytes=sample(1);
  const target={kind:'subject',subjectId:'de',slot:'primary'};
  const ids=await Promise.all(['job-one','job-two'].map(job=>plannedAudioLessonId(job,target)));
  assert.equal(await plannedAudioLessonId('job-one',target),ids[0]);
  assert.notEqual(ids[0],ids[1]);
  const hashes=await Promise.all(ids.map(async id=>(await lessonAudioVariant(id,audio,pair,'f')).hash));
  assert.notEqual(hashes[0],hashes[1]);
  assert.notEqual((await audioVariant(audio,pair,'f')).hash,hashes[0]);
  assert.notEqual((await lessonAudioVariant(ids[0],{...audio,rate:1},pair,'f')).hash,hashes[0]);
  const put=(id,hash)=>createAudio(bucket,{kind:'lesson',hash,mime:'audio/wav',bytes,durationMs:100,lessonId:id});
  await assert.rejects(put('../bad',hashes[0]),/invalid audio scope/);
  const first=(await put(ids[0],hashes[0])).object;
  const second=(await put(ids[1],hashes[1])).object;
  assert.equal((await put(ids[0],hashes[0])).state,'existing');
  assert.equal(bucket.objects.get(first.key),first);
  assert.notEqual(first.key,second.key);
  assert.equal(first.key,audioObjectKey(hashes[0],'audio/wav',ids[0]));
  db.sqlite.exec(`INSERT INTO subjects(id,learner_id,title,template,created_by,created_at,updated_at)
    VALUES('de','demo','Deutsch','skill','demo','now','now');`);
  for(let i=0;i<2;i++) {
    db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,payload,assigned_date,updated,subject_id,package_version)
      VALUES(?,'demo','{}',?,'now','de','3')`).run(ids[i],i?'2026-03-02':'2026-03-01');
    db.sqlite.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,
      skill_ids,difficulty,auto_gradable,prompt_hash,payload,created_at,stimulus,audio_hash_f)
      VALUES(?,'i1','demo','de','guided','recall','short','[]',1,1,'demo',?,'now','audio',?)`)
      .run(ids[i],JSON.stringify({audio}),hashes[i]);
    db.sqlite.prepare(`INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      VALUES(?,'de-DE',0.8,'[]',100,?,?,'fixture','now')`).run(hashes[i],bytes.byteLength,i?second.key:first.key);
    const digest=await audioByteDigest(bytes);
    db.sqlite.prepare('INSERT INTO audio_asset_digests(hash,byte_sha256) VALUES(?,?)').run(hashes[i],digest);
    db.sqlite.prepare(`INSERT INTO scoped_audio_versions VALUES(?,?,?,?,?,?,'f','fixture')`)
      .run(hashes[i],ids[i],i?second.key:first.key,i?second.version:first.version,digest,bytes.byteLength);
  }
  const viewer={id:'demo'}, req=new Request('https://demo.invalid/?learner=demo');
  const played=await playAudio(db,bucket,viewer,req,hashes[0]);
  assert.deepEqual(await played.arrayBuffer(),bytes);
  assert.equal(played.headers.get('Cache-Control'),'private, no-store');
  bucket.objects.set(first.key,{...first,version:'other-with-exact-same-bytes',body:new Response(bytes).body});
  await assert.rejects(playAudio(db,bucket,viewer,req,hashes[0]),{status:404});
  bucket.objects.set(first.key,first);
  db.sqlite.prepare(`UPDATE lesson_items SET audio_hash_f=NULL WHERE lesson_id=?`).run(ids[0]);
  db.sqlite.prepare(`UPDATE lesson_items SET audio_hash_f=? WHERE lesson_id=?`).run(hashes[0],ids[1]);
  await assert.rejects(playAudio(db,bucket,viewer,req,hashes[0]),{status:404});
});
