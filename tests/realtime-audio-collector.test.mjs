import test from 'node:test';
import assert from 'node:assert/strict';
import { RealtimeAudioCollector } from '../lib/audio/realtime-collector.ts';
import { MAX_PCM_WAV_BYTES, MAX_PCM_WAV_DURATION_MS, PCM_WAV_HEADER_BYTES, pcmWavDurationMs } from '../lib/audio/wav.ts';

const delta = (data, extra = {}) => ({type:'response.output_audio.delta', response_id:'r1', item_id:'i1', output_index:0, content_index:0, delta:data, ...extra});
const done = (status = 'completed', id = 'r1') => ({type:'response.done', response:{id,status}});
const collector = () => new RealtimeAudioCollector('r1');

test('bound completed response produces framed PCM WAV without inserting pauses', () => {
  const c = collector();
  c.event(delta('AQ==')); c.event(delta('AgME')); c.event(done());
  const wav = c.wav(), view = new DataView(wav), bytes = new Uint8Array(wav);
  assert.equal(new TextDecoder().decode(bytes.slice(0, 4)), 'RIFF');
  assert.equal(view.getUint32(4, true), 40);
  assert.equal(new TextDecoder().decode(bytes.slice(8, 16)), 'WAVEfmt ');
  assert.equal(view.getUint16(20, true), 1);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 24000);
  assert.equal(view.getUint32(28, true), 48000);
  assert.equal(view.getUint16(32, true), 2);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(new TextDecoder().decode(bytes.slice(36, 40)), 'data');
  assert.equal(view.getUint32(40, true), 4);
  assert.deepEqual([...bytes.slice(44)], [1,2,3,4]);
});

test('only the bound response can supply audio or complete it', () => {
  const c = collector();
  c.event(delta('AQI=', {response_id:'other'})); c.event(done('completed','other'));
  assert.throws(() => c.wav(), /incomplete/);
  const d = collector(); d.event(delta('AQI='));
  assert.throws(() => d.event(delta('AwQ=', {item_id:'other'})), /invalid_event/);
});

test('failed, incomplete, empty, odd and malformed audio fail closed', () => {
  for (const status of ['failed','incomplete','cancelled']) {
    const c = collector(); c.event(delta('AQI='));
    assert.throws(() => c.event(done(status)), /response_failed/);
    assert.throws(() => c.wav(), /response_failed/);
  }
  assert.throws(() => collector().wav(), /incomplete/);
  assert.throws(() => collector().event(done()), /invalid_audio/);
  const odd = collector(); odd.event(delta('AQ==')); assert.throws(() => odd.event(done()), /invalid_audio/);
  for (const data of ['@@==','AQ','AR==','']) assert.throws(() => collector().event(delta(data)), /invalid_audio/);
  assert.throws(() => collector().event(delta('AQI=', {response_id:undefined})), /invalid_event/);
  assert.throws(() => collector().event({type:'response.done'}), /invalid_event/);
});

test('WAV byte cap includes header and rejects overflow before completion', () => {
  const c = collector(), d = collector();
  const second = delta(Buffer.alloc(48_000).toString('base64'));
  for (let i=0;i<MAX_PCM_WAV_DURATION_MS/1000;i++) { c.event(second); d.event(second); }
  c.event(done());
  const wav = c.wav();
  assert.equal(wav.byteLength, MAX_PCM_WAV_BYTES);
  assert.equal(pcmWavDurationMs(wav), MAX_PCM_WAV_DURATION_MS);
  assert.equal(MAX_PCM_WAV_BYTES-PCM_WAV_HEADER_BYTES, 48_000*120);
  assert.throws(() => d.event(delta('AQI=')), /size_limit/);
  assert.throws(() => d.wav(), /size_limit/);
});

test('timeout and transport signals are terminal', () => {
  for (const [signal, error] of [['timeout','timeout'], ['transportError','transport_error']]) {
    const c = collector(); c.event(delta('AQI='));
    assert.throws(() => c[signal](), new RegExp(error));
    assert.throws(() => c.event(done()), new RegExp(error));
    assert.throws(() => c.wav(), new RegExp(error));
  }
  assert.throws(() => collector().event({type:'error'}), /transport_error/);
});
