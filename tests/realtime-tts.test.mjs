import test from 'node:test';
import assert from 'node:assert/strict';
import { realtimeTts, RealtimeTranscriptTextMismatch } from '../build/realtime-tts.ts';

class FakeSocket {
  listeners = new Map(); sent = []; closed = 0;
  addEventListener(type, fn) { const list = this.listeners.get(type) ?? new Set(); list.add(fn); this.listeners.set(type, list); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.closed++; }
  emit(type, value = {}) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(value); }
  event(value) { this.emit('message', {data: JSON.stringify(value)}); }
}
const created = (id = 'r1') => ({type:'response.created',response:{id}});
const delta = (id = 'r1') => ({type:'response.output_audio.delta',response_id:id,item_id:'i1',output_index:0,content_index:0,delta:'AQI='});
const audioDone = () => ({...delta(),type:'response.output_audio.done'});
function ready(socket, rate=1) {
  socket.event({type:'session.created'});
  socket.event({type:'session.updated',session:{audio:{output:{format:{type:'audio/pcm',rate:24000},voice:'marin',speed:rate}}}});
}
const transcript = (text = 'Hello', id = 'r1') => ({type:'response.output_audio_transcript.done',response_id:id,item_id:'i1',output_index:0,content_index:0,transcript:text});
const done = (status = 'completed', id = 'r1') => ({type:'response.done',response:{id,status}});
function setup(extra = {}) {
  const socket = new FakeSocket(); let dialOptions;
  const promise = realtimeTts({text:'Hello',voice:'marin',dial: o => (dialOptions = o, socket),...extra});
  return {socket,promise,get dialOptions() { return dialOptions; }};
}

test('isolated one-turn request produces a WAV only after exact transcript and completion', async () => {
  const s = setup(); ready(s.socket);
  assert.deepEqual(s.dialOptions, {model:'gpt-realtime-2.1-mini'});
  const request = s.socket.sent[1];
  assert.equal(request.type,'response.create'); assert.equal(request.response.conversation,'none');
  assert.deepEqual(request.response.output_modalities,['audio']);
  assert.deepEqual(request.response.audio.output,{format:{type:'audio/pcm',rate:24000},voice:'marin'});
  assert.deepEqual(request.response.input,[{type:'message',role:'user',content:[{type:'input_text',text:'Hello'}]}]);
  s.socket.event(created()); s.socket.event(delta()); s.socket.event(audioDone()); s.socket.event(transcript()); s.socket.event(done());
  assert.deepEqual([...new Uint8Array(await s.promise).slice(44)],[1,2]);
  assert.equal(s.socket.closed,1); assert.equal(s.socket.listeners.get('message').size,0);
});

test('partial, mismatched, failed, unbound, and multiple responses fail closed', async () => {
  const scenarios = [
    [created(), {...delta(),event_id:'duplicate'}, {...delta(),event_id:'duplicate'}],
    [created(),delta(),audioDone(),delta()],
    [created(),delta(),transcript(),done()],
    [created(),delta(),done()], [created(),delta(),transcript('hello'),done()],
    [created(),delta(),transcript(),done('failed')], [delta()],
    [created(),created('r2')], [created(),delta('r2')],
    [created(),delta(),transcript('Hello','r2')], [created(),delta(),transcript(),done('completed','r2')],
    [created(),transcript(),done()], [created(),delta(),transcript(),transcript()],
    [created(),delta(),{...transcript(),item_id:'other'},done()],
  ];
  for (const events of scenarios) {
    const s = setup(); ready(s.socket); for (const event of events) s.socket.event(event);
    await assert.rejects(s.promise,error=>!(error instanceof RealtimeTranscriptTextMismatch));
    assert.equal(s.socket.closed,1);
  }
});

test('only a completed same-stream text mismatch has a typed error', async () => {
  const s = setup(); ready(s.socket);
  for (const event of [created(),delta(),audioDone(),transcript('hello'),done()]) s.socket.event(event);
  await assert.rejects(s.promise,RealtimeTranscriptTextMismatch);
  assert.equal(s.socket.closed,1);
});

test('close, error, abort, timeout and malformed messages reject without exposing payload', async () => {
  for (const cause of ['close','error','abort','timeout','malformed']) {
    const controller = new AbortController(); const s = setup({signal:controller.signal,timeoutMs:10});
    ready(s.socket); s.socket.event(created()); s.socket.event(delta());
    if (cause === 'abort') controller.abort();
    else if (cause === 'malformed') s.socket.emit('message',{data:'secret text'});
    else if (cause !== 'timeout') s.socket.emit(cause);
    await assert.rejects(s.promise, error => !error.message.includes('secret') && !error.message.includes('Hello'));
    assert.equal(s.socket.closed,1);
  }
});

test('input validation, dial and send failures do not expose source text', async () => {
  await assert.rejects(realtimeTts({text:' ',voice:'marin',dial:()=>{throw Error('unused');}}), /invalid_input/);
  await assert.rejects(realtimeTts({text:'Hello',voice:'marin',dial:()=>{throw Error('Hello');}}), /transport_error/);
  const socket = new FakeSocket(); socket.send = () => { throw Error('Hello'); };
  const promise = realtimeTts({text:'Hello',voice:'marin',dial:()=>socket}); ready(socket);
  await assert.rejects(promise, /^Error: transport_error$/);
});

test('the adapter confirms slow Mandarin playback before sending a response', async () => {
  const s = setup({rate:0.8,locale:'zh-CN'});
  ready(s.socket,0.8);
  assert.equal(s.socket.sent[0].session.audio.output.speed,0.8);
  assert.match(s.socket.sent[1].response.instructions,/Mandarin Chinese/);
  s.socket.event(created()); s.socket.event(delta()); s.socket.event(audioDone());
  s.socket.event(transcript()); s.socket.event(done());
  assert.equal((await s.promise).byteLength,46);

  const mismatch = setup({rate:0.8});
  ready(mismatch.socket);
  await assert.rejects(mismatch.promise,/invalid_audio_config/);
  assert.equal(mismatch.socket.sent.length,1);
});
