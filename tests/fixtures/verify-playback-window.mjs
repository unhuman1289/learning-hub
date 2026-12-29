import { channel } from 'node:diagnostics_channel';
import { readLessonSubmissions } from '../../lib/evidence/submit.ts';
import assert from 'node:assert/strict';
import { playAudio } from '../../lib/audio/playback.ts';
import { readLessonV2 } from '../../lib/lesson-v2/store.ts';
import { recordListeningPlay, revealListening } from '../../lib/lesson-v2/actions.ts';

// Shared assertions for real issued Goal, sealed and ordinary listening fixtures.
// Inspect the original rows, including the answer, skill links and grade evidence.
export async function assertPlaybackWindow(db, bucket, learner, lesson, hashes, deadline) {
  const view = at => readLessonV2(db, learner, lesson, new Set(), true, at);
  const history = async () => Promise.all([
    'SELECT * FROM learning_lessons WHERE id=?',
    'SELECT * FROM lesson_items WHERE lesson_id=? ORDER BY item_id',
    'SELECT * FROM submissions WHERE lesson_id=? ORDER BY id',
    'SELECT * FROM attempts WHERE lesson_id=? ORDER BY id',
    'SELECT g.* FROM grades g JOIN attempts a ON a.id=g.attempt_id WHERE a.lesson_id=? ORDER BY g.id',
    'SELECT * FROM error_patterns WHERE learner_id=(SELECT user_id FROM learning_lessons WHERE id=?) ORDER BY id',
  ].map(async sql => (await db.prepare(sql).bind(lesson).all()).results));
  const original = await history();
  assert.ok(original[3].length && original[4].length);
  const before = new Date(+deadline - 1);
  const available = await view(before);
  const items = available.items.filter(i => i.audio);
  assert(items.length);
  const sources = new Set();
  for (const { audio } of items) {
    assert.equal(audio.expiresAt, deadline.toISOString());
    assert.equal(audio.lines, undefined);
    for (const url of Object.values(audio.src)) {
      const target = new URL(url, 'https://fixture.test');
      assert.equal(target.searchParams.get('lesson'),lesson);
      sources.add(target.pathname.split('/').pop());
    }
  }
  assert.deepEqual(sources,new Set(hashes));
  for (const hash of sources) {
    const url = 'https://fixture.test/api/audio/' + hash + '?lesson=' + lesson;
    const play = (storage, at, headers) => playAudio(db, storage, {id:learner}, new Request(url, {headers}), hash, () => at);
    const head = (storage, at) => playAudio(db, storage, {id:learner}, new Request(url, {method:'HEAD'}), hash, () => at);
    const metadata = await head(bucket,before);
    assert.equal(metadata.status,200);
    assert(Number(metadata.headers.get('Content-Length'))>0);
    assert.equal(metadata.body,null);
    const prefix = await play(bucket,before,{Range:'bytes=0-3'});
    assert.equal(prefix.status,206);
    assert.equal(prefix.headers.get('Cache-Control'),'private, no-store');
    assert.equal((await prefix.arrayBuffer()).byteLength,4);
    const denied = {get(){ assert.fail('Expired playback reached storage'); }};
    await assert.rejects(head(denied,deadline),{status:404});
    await assert.rejects(head(denied,new Date(+deadline+1)),{status:404});
    await assert.rejects(play(denied,deadline),{status:404});
    await assert.rejects(play(denied,new Date(+deadline+1),{Range:'bytes=-2','If-None-Match':'"'+hash+'"'}),{status:404});
  }
  const expired = await view(deadline);
  for (const {id,audio} of expired.items.filter(i => i.audio)) {
    assert.equal(audio.unavailable,'expired');
    assert.equal(audio.src,undefined);
    assert.equal(audio.lines,undefined);
    assert.equal(audio.durationMs,items.find(i=>i.id===id).audio.durationMs);
    await assert.rejects(recordListeningPlay(db,learner,lesson,id,true,deadline),{status:409});
    await assert.rejects(revealListening(db,learner,lesson,id,'extra',deadline),{status:409});
  }
  assert.deepEqual(await history(),original);
}

export async function assertHistoryOnly(db, learner, lesson, hashes, at, fixture) {
  const view = await readLessonV2(db,learner,lesson,new Set(),true,at);
  const prompts = view.items.filter(i=>i.audio);
  assert(prompts.length && prompts.every(i=>i.audio.unavailable==='expired' && !i.audio.src));
  for (const {id} of prompts) {
    await assert.rejects(recordListeningPlay(db,learner,lesson,id,false,at),{status:409});
    await assert.rejects(revealListening(db,learner,lesson,id,'slow',at),{status:409});
  }
  const bucket = {get(){ assert.fail('Restored history must not request original audio'); }};
  for(const hash of hashes){
    const target=new Request('https://fixture.test/api/audio/'+hash+'?lesson='+lesson);
    await assert.rejects(playAudio(db,bucket,{id:learner},target,hash,()=>at),{status:404});
  }
  // An optional in-process test observer can exercise the same synthetic
  // recovery SQL through the authenticated local Worker. No production hooks.
  const recovered=channel('learn.test.recovered-listening');
  if(fixture && recovered.hasSubscribers){
    const history=(await readLessonSubmissions(db,learner,lesson)).flatMap(s=>s.attempts.map(
      ({item_id,answer,score,result,feedback,correction,support,status})=>({item_id,answer,score,result,feedback,correction,support,status})));
    recovered.publish({fixture,learner,lesson,hashes,history});
  }
}
