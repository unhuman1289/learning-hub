import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { transformSync } from 'esbuild';
import { Miniflare } from 'miniflare';
import { useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../lib/api-error.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { openAiRealtimeLanguageVoices } from '../lib/audio/openai-voices.ts';
import { playAudio } from '../lib/audio/playback.ts';
import { pcmWavDurationMs } from '../lib/audio/wav.ts';
import { MANAGE_COOKIE, PROFILE_COOKIE, signValue } from '../lib/household.ts';
import { authorizeViewer, prepareQaListening, readGrant, serveAudio, ZH_LISTEN } from '../lib/qa/de-listen.ts';
import { audioSpec, fixture, initialPreview, LINE, previewReducer, QA_VERSION, SUNSET } from '../lib/qa/de-listen-fixture.ts';
import * as zh from '../lib/qa/zh-listen-fixture.ts';

const now = Date.parse('2026-12-14T01:00:00Z');
const subject = 'sub_' + 'a'.repeat(20);
const zhSubject = 'sub_' + 'b'.repeat(20);
const learner = 'synthetic_qa_adult';
const title = 'Synthetic notebook title';
const admin = { id: learner, role: 'admin' };
const viewer = { id: learner, role: 'learner' };
const grant = learner + ':' + subject + ':' + SUNSET;
const prepareUrl = 'https://hub.invalid/api/admin/qa/de-listen/prepare';
const audioUrl = 'https://hub.invalid/api/qa/de-listen/audio/';
const zhGrant = learner + ':' + zhSubject + ':' + SUNSET;
const zhPrepareUrl = 'https://hub.invalid/api/admin/qa/zh-listen/prepare';
const zhAudioUrl = 'https://hub.invalid/api/qa/zh-listen/audio/';
const prepareReq = (init = {}, url = prepareUrl) =>
  new Request(url, { method: 'POST', headers: { Origin: 'https://hub.invalid' }, ...init });
const status = code => error => error instanceof ApiError && error.status === code;
const denied = error => status(404)(error) && error.message === 'Không tìm thấy bản xem thử.';

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE user(id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE learner_settings(user_id TEXT PRIMARY KEY, role TEXT);
    CREATE TABLE guardians(learner_id TEXT, guardian_id TEXT);
    CREATE TABLE subjects(id TEXT PRIMARY KEY, learner_id TEXT, title TEXT, status TEXT, sensitivity TEXT,
      learning_purpose TEXT, target_language TEXT, legacy_track TEXT);
    CREATE TABLE audio_assets(hash TEXT);
    CREATE TABLE lesson_items(learner_id TEXT, audio_hash_f TEXT, audio_hash_m TEXT);
    CREATE TABLE attempts(id TEXT);
    CREATE TABLE learning_lessons(id TEXT);
    CREATE TABLE ai_speech_calls(hash TEXT);
    CREATE TABLE household_settings(id INTEGER PRIMARY KEY, manage_pin_sha256 TEXT);
  `);
  sqlite.prepare("INSERT INTO user VALUES (?,'active')").run(learner);
  sqlite.prepare("INSERT INTO learner_settings VALUES (?,'adult')").run(learner);
  sqlite.prepare("INSERT INTO subjects VALUES (?,?,?,'active','normal','language','de-DE',NULL)").run(subject, learner, title);
  const statements = [];
  const db = () => ({ prepare(sql) {
    assert.match(sql, /^SELECT\b/i);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|REPLACE|PRAGMA|ATTACH)\b/i);
    statements.push(sql);
    return { bind: (...params) => ({ first: async () => sqlite.prepare(sql).get(...params) ?? null }) };
  } });
  const snapshot = () => sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(({name}) => [name, sqlite.prepare('SELECT * FROM ' + name).all()]);
  return { sqlite, db, statements, snapshot };
}

class SyntheticSocket {
  listeners = new Map();
  frames = [];
  closed = false;

  constructor(options) { this.options = options; }
  addEventListener(type, cb) { this.listeners.set(type, cb); }
  removeEventListener(type) { this.listeners.delete(type); }
  close() { this.closed = true; }
  accept() { queueMicrotask(() => this.emit({ type: 'session.created' })); }
  emit(event) { this.listeners.get('message')?.({ data: JSON.stringify(event) }); }
  send(payload) {
    const frame = JSON.parse(payload);
    this.frames.push(frame);
    queueMicrotask(() => {
      if (frame.type === 'session.update') {
        this.emit({ type: 'session.updated', session: frame.session });
        return;
      }
      const stream = { response_id: 'r1', item_id: 'i1', output_index: 0, content_index: 0 };
      this.emit({ type: 'response.created', response: { id: stream.response_id } });
      this.emit({ type: 'response.output_audio.delta', delta: Buffer.alloc(this.options.pcmBytes ?? 96_000, 1).toString('base64'), ...stream });
      this.emit({ type: 'response.output_audio.done', ...stream });
      this.emit({ type: 'response.output_audio_transcript.done', transcript: this.options.transcript ?? (this.options.mismatch ? 'Falsch.' : LINE), ...stream });
      this.emit({ type: 'response.done', response: { id: stream.response_id, status: 'completed' } });
    });
  }
}

function provider(options = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    const socket = new SyntheticSocket(options);
    calls.push({ url, init, socket });
    if (options.transportFailure) throw new DOMException('Synthetic timeout', 'TimeoutError');
    return { status: 101, webSocket: socket };
  };
  return { calls, fetcher };
}

const getEnv = UPLOADS => ({
  QA_DE_LISTEN_GRANT: grant, OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'synthetic-not-a-credential', UPLOADS,
});
const prepare = (db, env, fetcher, user = admin, req = prepareReq(), clock = () => now) =>
  prepareQaListening(db, user, req, env, fetcher, clock);
const media = (db, env, voice = 'f', headers = {}, user = viewer, url = audioUrl + voice) =>
  serveAudio(db, user, env, new Request(url, { headers }), voice, now);
const keyFor = async voice => {
  const { hash } = await audioVariant(audioSpec, openAiRealtimeLanguageVoices['de-DE'], voice);
  return 'qa/' + QA_VERSION + '/' + hash + '.wav';
};

test('authorization rejects malformed or closed grants and out-of-scope requests before any provider or R2 work', async t => {
  const { sqlite, db, statements } = setup();
  const bucket = new Proxy({}, { get: () => assert.fail('denied request touched R2') });
  const env = getEnv(bucket);
  const { fetcher, calls } = provider();
  assert.equal(readGrant(env, now).expires, Date.parse(SUNSET));
  assert.equal(readGrant({ ...env, QA_DE_LISTEN_GRANT: grant.replace('00Z', '00.000Z') }, now).learnerId, learner);
  for (const value of [
    undefined, '', grant + '\n', grant + ':extra', 'bad/id:' + subject + ':' + SUNSET,
    grant.replace(subject, 'sub_bad'), grant.replace(SUNSET, '2026-12-14T01:00:00Z'),
    grant.replace(SUNSET, '2026-12-17T01:00:01Z'), grant.replace(SUNSET, '2026-12-16T00:00:01Z'),
    grant.replace(SUNSET, '2026-11-31T12:00:00Z'), grant.replace(SUNSET, '2026-12-14T24:00:00Z'),
    grant.replace(SUNSET, '2026-12-16T00:00:00+00:00'),
  ]) {
    const bad = { ...env, QA_DE_LISTEN_GRANT: value };
    await assert.rejects(prepare(db, bad, fetcher), denied);
    await assert.rejects(authorizeViewer(db, viewer, bad, now), denied);
    await assert.rejects(media(db, bad), denied);
  }
  assert.throws(() => readGrant(env, Date.parse(SUNSET) - 72 * 60 * 60 * 1000 - 1), denied);
  for (const [user, req, check] of [
    [null, prepareReq(), status(401)],
    [viewer, prepareReq(), status(403)],
    [admin, prepareReq({ headers: {} }), status(403)],
    [admin, prepareReq({ headers: { Origin: 'https://elsewhere.invalid' } }), status(403)],
    [admin, prepareReq({ body: 'untrusted text' }), status(400)],
    [admin, prepareReq({ body: new Uint8Array([0xef, 0xbb, 0xbf]), headers: { Origin: 'https://hub.invalid', 'Content-Length': '0' } }), status(400)],
    [admin, prepareReq({ headers: { Origin: 'https://hub.invalid', 'Content-Length': '00' } }), status(400)],
    [admin, prepareReq({ headers: { Origin: 'https://hub.invalid', 'Content-Length': '2' } }), status(400)],
    [admin, prepareReq({}, prepareUrl + '?text=unknown'), status(400)],
    [{ ...admin, id: 'foreign_admin' }, prepareReq(), denied],
  ]) await assert.rejects(prepare(db, env, fetcher, user, req), check);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = false;
  const stalled = new ReadableStream({ cancel() { cancelled = true; } });
  const rejected = assert.rejects(prepare(db, env, fetcher, admin, prepareReq({ body: stalled, duplex: 'half' })), status(400));
  t.mock.timers.tick(1_000);
  await rejected;
  assert.equal(cancelled, true);
  t.mock.timers.reset();
  for (const user of [null, { id: 'foreign_admin', role: 'admin' }, { id: 'guardian' }, { id: 'another_profile' }]) {
    await assert.rejects(authorizeViewer(db, user, env, now), denied);
    await assert.rejects(media(db, env, 'f', {}, user), denied);
  }
  assert.equal(statements.length, 0);
  for (const missingBinding of [{ OPENAI_ENABLED: 'false' }, { OPENAI_API_KEY: '' }, { UPLOADS: undefined }]) {
    await assert.rejects(prepare(db, { ...env, ...missingBinding }, fetcher), status(503));
  }
  const rejectedTargets = [
    ["UPDATE learner_settings SET role='child'", "UPDATE learner_settings SET role='adult'"],
    ['DELETE FROM learner_settings', "INSERT INTO learner_settings SELECT id,'adult' FROM user"],
    ["INSERT INTO guardians VALUES ('" + learner + "','guardian')", 'DELETE FROM guardians'],
    ["UPDATE user SET status='inactive'", "UPDATE user SET status='active'"],
    ["UPDATE subjects SET status='archived'", "UPDATE subjects SET status='active'"],
    ["UPDATE subjects SET sensitivity='clinical'", "UPDATE subjects SET sensitivity='normal'"],
    ["UPDATE subjects SET target_language='de-AT'", "UPDATE subjects SET target_language='de-DE'"],
    ["UPDATE subjects SET learning_purpose='knowledge'", "UPDATE subjects SET learning_purpose='language'"],
    ["UPDATE subjects SET learner_id='another_profile'", "UPDATE subjects SET learner_id='" + learner + "'"],
  ];
  for (const [disable, restore] of rejectedTargets) {
    sqlite.exec(disable);
    await assert.rejects(prepare(db, env, fetcher), denied);
    await assert.rejects(authorizeViewer(db, viewer, env, now), denied);
    await assert.rejects(media(db, env), denied);
    sqlite.exec(restore);
  }
  assert.equal(calls.length, 0);
  assert.equal((await authorizeViewer(db, viewer, env, now)).title, title);
  sqlite.close();
});

test('real local R2 preconditions enforce the two-session cap through concurrent prepare and failed retries', async t => {
  const mf = new Miniflare({
    modules: true, script: 'export default { fetch: () => new Response() }',
    r2Buckets: ['OK', 'MISMATCH', 'R2_FAIL', 'REVOKE', 'TRANSPORT', 'EXPIRE', 'HALF_MS'],
  });
  t.after(() => mf.dispose());
  const { sqlite, db, snapshot } = setup();
  t.after(() => sqlite.close());
  const before = snapshot();
  const bucket = await mf.getR2Bucket('OK');
  const env = getEnv(bucket);
  const { fetcher, calls } = provider();
  const result = await Promise.allSettled(Array.from({ length: 10 }, () => prepare(db, env, fetcher)));
  assert.ok(result.some(r => r.status === 'fulfilled'));
  for (const r of result) {
    if (r.status === 'fulfilled') assert.deepEqual(r.value, { ready: { f: true, m: true } });
    else assert.ok(status(409)(r.reason), String(r.reason?.stack));
  }
  assert.deepEqual(await prepare(db, env, fetcher), { ready: { f: true, m: true } });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.socket.frames[0].session.audio.output.voice), ['marin', 'cedar']);
  for (const { url, init, socket } of calls) {
    assert.equal(url, 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.Authorization, 'Bearer synthetic-not-a-credential');
    const [session, request] = socket.frames;
    assert.equal(socket.closed, true);
    assert.equal(socket.frames.length, 2);
    assert.equal(session.session.audio.output.speed, 0.8);
    assert.deepEqual(request.response.input, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: LINE }] }]);
    assert.equal(request.response.conversation, 'none');
    for (const value of [learner, subject, title, grant]) assert.ok(!JSON.stringify(socket.frames).includes(value));
  }

  const keys = await Promise.all(['f', 'm'].map(keyFor));
  assert.deepEqual((await bucket.list()).objects.map(o => o.key).sort(), keys.flatMap(k => [k, k + '.reserve']).sort());
  assert.equal((await authorizeViewer(db, viewer, env, now)).title, title);
  assert.equal((await authorizeViewer(db, admin, env, now)).title, title);
  const full = await media(db, env);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(full.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(full.headers.get('Content-Type'), 'audio/wav');
  assert.equal(full.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(pcmWavDurationMs(await full.arrayBuffer()), 2000);
  for (const [range, contentRange, bytes] of [
    ['bytes=0-1', 'bytes 0-1/96044', [82, 73]],
    ['bytes=-2', 'bytes 96042-96043/96044', [1, 1]],
    ['bytes=96042-', 'bytes 96042-96043/96044', [1, 1]],
  ]) {
    const response = await media(db, env, 'm', { Range: range });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), contentRange);
    assert.equal(response.headers.get('Content-Length'), '2');
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], bytes);
  }
  const invalid = await media(db, env, 'f', { Range: 'bytes=96044-' });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('Content-Range'), 'bytes */96044');
  const nonMatchingETag = await media(db, env, 'f', { Range: 'bytes=0-1', 'If-Range': '"other-revision"' });
  assert.equal(nonMatchingETag.status, 200);
  await nonMatchingETag.body.cancel();
  await assert.rejects(media(db, env, 'x'), denied);
  await assert.rejects(media(db, env, 'f', {}, viewer, audioUrl + 'f?learner=other'), denied);
  const hash = keys[0].split('/').at(-1).slice(0, -4);
  await assert.rejects(playAudio(db(), bucket, viewer, new Request('https://hub.invalid/api/audio/' + hash), hash), status(404));

  for (const [name, options] of [['MISMATCH', { mismatch: true }], ['TRANSPORT', { transportFailure: true }], ['R2_FAIL', {}]]) {
    const storage = await mf.getR2Bucket(name);
    const testBucket = name === 'R2_FAIL' ? {
      head: key => storage.head(key),
      put: (key, ...args) => key.endsWith('.wav') ? Promise.reject(new Error('synthetic R2 failure')) : storage.put(key, ...args),
    } : storage;
    const failureEnv = getEnv(testBucket);
    const failure = provider(options);
    await assert.rejects(prepare(db, failureEnv, failure.fetcher), status(503));
    await assert.rejects(prepare(db, failureEnv, failure.fetcher), status(409));
    assert.equal(failure.calls.length, 1);
    assert.deepEqual((await storage.list()).objects.map(o => o.key), [keys[0] + '.reserve']);
  }

  const revokeStorage = await mf.getR2Bucket('REVOKE');
  const revokeEnv = getEnv({
    head: key => revokeStorage.head(key),
    async put(key, ...args) {
      const result = await revokeStorage.put(key, ...args);
      if (result && key === keys[1] + '.reserve') sqlite.exec("UPDATE subjects SET status='archived'");
      return result;
    },
  });
  const revoked = provider();
  await assert.rejects(prepare(db, revokeEnv, revoked.fetcher), denied);
  assert.equal(revoked.calls.length, 1);
  sqlite.exec("UPDATE subjects SET status='active'");
  await assert.rejects(prepare(db, revokeEnv, revoked.fetcher), status(409));
  assert.equal(revoked.calls.length, 1);
  await assert.rejects(media(db, revokeEnv, 'f'), denied);
  await assert.rejects(media(db, revokeEnv, 'm'), denied);

  const expireStorage = await mf.getR2Bucket('EXPIRE');
  const expired = provider();
  let time = now;
  const expireEnv = getEnv({
    head: key => expireStorage.head(key),
    async put(key, ...args) {
      const result = await expireStorage.put(key, ...args);
      time = Date.parse(SUNSET);
      return result;
    },
  });
  await assert.rejects(prepare(db, expireEnv, expired.fetcher, admin, prepareReq(), () => time), denied);
  assert.equal(expired.calls.length, 0);

  await t.test('half-millisecond PCM length stays ready after R2 readback', async () => {
    const halfMsEnv = getEnv(await mf.getR2Bucket('HALF_MS'));
    const halfMs = provider({ pcmBytes: 192_024 });
    const receipt = { ready: { f: true, m: true } };
    assert.deepEqual(await prepare(db, halfMsEnv, halfMs.fetcher), receipt);
    assert.deepEqual(await prepare(db, halfMsEnv, halfMs.fetcher), receipt);
    assert.equal(halfMs.calls.length, 2);
    for (const voice of ['f', 'm']) {
      const response = await media(db, halfMsEnv, voice);
      assert.equal(response.status, 200);
      const wav = await response.arrayBuffer();
      assert.equal(wav.byteLength, 192_068);
      assert.equal(pcmWavDurationMs(wav), 4_000);
    }
  });
  assert.deepEqual(snapshot(), before);
});

test('preview interactions are local, including hint and transcript eligibility', () => {
  let state = initialPreview;
  assert.equal(previewReducer(state, { type: 'check' }), state);
  for (let i = 0; i < 2; i++) state = previewReducer(state, { type: 'played' });
  assert.equal(state.hints, 0);
  assert.equal(previewReducer(state, { type: 'slow' }).hints, 1);
  state = previewReducer(state, { type: 'played' });
  assert.equal(state.hints, 1);
  state = previewReducer(state, { type: 'hint' });
  assert.equal(state.hints, 2);
  state = previewReducer(state, { type: 'choose', choice: fixture.key });
  assert.equal(state.checked, false);
  state = previewReducer(state, { type: 'check' });
  assert.equal(state.checked && state.choice === fixture.key, true);
  state = previewReducer(state, { type: 'choose', choice: 'c' });
  assert.equal(state.checked, false);
  state = previewReducer(state, { type: 'check' });
  assert.equal(state.checked && state.choice !== fixture.key, true);
  assert.deepEqual(initialPreview, { choice: '', checked: false, plays: 0, hints: 0 });

  const client = readFileSync(new URL('../app/qa/de-listen/preview.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(client, /fetch\s*\(|sendBeacon|localStorage|sessionStorage|indexedDB|document\.cookie|<form\b|\/api\/lessons\//);
  assert.match(client, /state\.checked &&/);
  assert.match(client, /slow \? 0\.8 : 1/);
  const audioPaths = new Set([...client.matchAll(/['"]\/api\/(.*?)['"]/g)].map(match => match[1]));
  assert.deepEqual(audioPaths, new Set(['qa/de-listen/audio/', 'qa/zh-listen/audio/']));
  assert.match(client, /src=\{audioPath \+ voice\}/);
});

test('only the authorized admin preview mounts preparation, with an explicit empty POST and a verified receipt', async t => {
  const { sqlite, db, statements, snapshot } = setup();
  t.after(() => sqlite.close());
  t.mock.timers.enable({ apis: ['Date'], now });
  let user = viewer;
  let cookies = '';
  const notFound = { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' };
  const runtime = {
    env: { QA_DE_LISTEN_GRANT: grant, OPENAI_ENABLED: 'false' },
    storage: db,
    getHubUser: async () => user,
    headers: async () => new Headers({ Cookie: cookies }),
    notFound: () => { throw Object.assign(new Error('Not found'), notFound); },
    useState,
  };
  const key = Symbol.for('qa-de-listen-ui-test');
  globalThis[key] = runtime;
  const binding = 'globalThis[Symbol.for("qa-de-listen-ui-test")]';
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const stub = (name) => ({
        url: 'data:text/javascript,export const ' + name + '=(...args)=>' + binding + '.' + name + '(...args)',
        shortCircuit: true,
      });
      if (specifier === 'cloudflare:workers')
        return { url: 'data:text/javascript,export const env=' + binding + '.env', shortCircuit: true };
      if (specifier.endsWith('/db/storage')) return stub('storage');
      if (specifier.endsWith('/lib/auth/session')) return stub('getHubUser');
      if (specifier === 'react' && context.parentURL?.endsWith('/prepare-control.tsx')) return stub('useState');
      if (specifier === 'next/navigation') return stub('notFound');
      if (specifier === 'next/headers') return stub('headers');
      if (/^\.{1,2}\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier)) {
        return next(specifier + (['../listening-page', './de-listen/preview', './de-listen/prepare-control'].includes(specifier) ? '.tsx' : '.ts'), context);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.endsWith('.tsx')) return {
        format: 'module', shortCircuit: true,
        source: transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic' }).code,
      };
      return next(url, context);
    },
  });
  t.after(() => { hooks.deregister(); delete globalThis[key]; });
  const { default: Page } = await import('../app/qa/de-listen/page.tsx');
  const { PrepareControl } = await import('../app/qa/de-listen/prepare-control.tsx');
  const { POST } = await import('../app/api/admin/qa/de-listen/prepare/route.ts');
  const { GET } = await import('../app/api/qa/de-listen/audio/[voice]/route.ts');
  const page = async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
  let respond;
  const fetchMock = t.mock.method(globalThis, 'fetch', () => respond());
  const before = snapshot();

  assert.match(await page(), /Kiểm tra/);
  assert.doesNotMatch(await page(), /Chuẩn bị âm thanh|\/api\/admin\//);
  assert.equal((await POST(prepareReq())).status, 403);
  user = { ...admin, id: 'foreign_admin' };
  await assert.rejects(page, notFound);
  user = admin;
  for (const headers of [{ Origin: 'https://hub.invalid' }, { Origin: 'https://hub.invalid', 'Content-Length': '0' }]) {
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(0));
      controller.close();
    } });
    const request = prepareReq({ body, duplex: 'half', headers });
    assert.ok(request.body);
    assert.equal((await POST(request)).status, 503);
  }
  delete runtime.env.QA_DE_LISTEN_GRANT;
  await assert.rejects(page, notFound);
  runtime.env.QA_DE_LISTEN_GRANT = grant;
  sqlite.exec("UPDATE subjects SET status='archived'");
  await assert.rejects(page, notFound);
  sqlite.exec("UPDATE subjects SET status='active'");
  const markup = await page();
  assert.match(markup, /<button type="button"[^>]*>Chuẩn bị âm thanh<\/button>/);
  assert.doesNotMatch(markup, /<form\b|<input\b(?![^>]*type="radio")|\/api\/admin\//);
  assert.deepEqual(snapshot(), before);

  const secret = 'synthetic-household-signing-secret';
  const future = String(now / 1000 + 300);
  const signed = await signValue(secret, future);
  const manage = MANAGE_COOKIE + '=' + signed;
  const profile = PROFILE_COOKIE + '=' + await signValue(secret, learner);
  const otherProfile = PROFILE_COOKIE + '=' + await signValue(secret, 'another_profile');
  const householdPost = (cookie = cookies, origin = 'https://hub.invalid', body) =>
    POST(prepareReq({ headers: { Origin: origin, Cookie: cookie }, body }));
  Object.assign(runtime.env, {
    HOUSEHOLD_GATE: 'passphrase',
    PROFILE_COOKIE_SECRET: secret,
    OPENAI_ENABLED: 'true',
    OPENAI_API_KEY: 'synthetic-not-a-credential',
    UPLOADS: {
      head: async () => ({ size: 96_044, httpMetadata: { contentType: 'audio/wav' }, customMetadata: { durationMs: '2000' } }),
      get: () => assert.fail('manager without a profile read audio'),
    },
  });
  user = null;
  cookies = manage;
  for (const pin of [null, '']) {
    await assert.rejects(page, notFound);
    assert.equal((await householdPost()).status, 403);
    sqlite.prepare('INSERT OR REPLACE INTO household_settings VALUES (1, ?)').run(pin);
  }
  await assert.rejects(page, notFound);
  assert.equal((await householdPost()).status, 403);
  sqlite.prepare('UPDATE household_settings SET manage_pin_sha256=?').run('synthetic-configured-marker');
  const householdBefore = snapshot();
  for (const invalid of [
    '',
    profile,
    MANAGE_COOKIE + '=' + await signValue(secret + '-wrong', future),
    MANAGE_COOKIE + '=' + (Number(future) + 60) + signed.slice(signed.indexOf('.')),
    MANAGE_COOKIE + '=' + await signValue(secret, String(now / 1000)),
    manage + '; ' + otherProfile,
  ]) {
    cookies = invalid;
    await assert.rejects(page, notFound);
    assert.equal((await householdPost()).status, 403);
  }
  cookies = manage;
  const manageMarkup = await page();
  assert.match(manageMarkup, /Chuẩn bị âm thanh/);
  assert.doesNotMatch(manageMarkup, /Nghe tiếng Đức|Bản xem thử|Synthetic notebook title|synthetic_qa_adult|Kiểm tra|<audio\b|<input\b|<form\b|\/api\//);
  assert.equal((await householdPost('')).status, 403);
  assert.equal((await householdPost(manage, 'https://elsewhere.invalid')).status, 403);
  assert.equal((await householdPost(manage, 'https://hub.invalid', '{}')).status, 400);
  const audio = await GET(new Request(audioUrl + 'f', { headers: { Cookie: manage } }), { params: Promise.resolve({ voice: 'f' }) });
  assert.equal(audio.status, 404);
  const receipt = await householdPost();
  assert.equal(receipt.status, 200);
  assert.deepEqual(await receipt.json(), { ready: { f: true, m: true } });
  delete runtime.env.QA_DE_LISTEN_GRANT;
  await assert.rejects(page, notFound);
  assert.equal((await householdPost()).status, 404);
  runtime.env.QA_DE_LISTEN_GRANT = grant;
  sqlite.exec("UPDATE subjects SET sensitivity='clinical'");
  await assert.rejects(page, notFound);
  assert.equal((await householdPost()).status, 404);
  sqlite.exec("UPDATE subjects SET sensitivity='normal'");

  user = { ...admin, id: 'another_profile' };
  cookies = manage + '; ' + otherProfile;
  await assert.rejects(page, notFound);
  assert.equal((await householdPost()).status, 404);
  user = admin;
  for (const invalid of [manage, profile, manage + '; ' + otherProfile]) {
    cookies = invalid;
    const regularMarkup = await page();
    assert.match(regularMarkup, /Kiểm tra/);
    assert.doesNotMatch(regularMarkup, /Chuẩn bị âm thanh/);
    assert.equal((await householdPost()).status, 403);
  }
  cookies = manage + '; ' + profile;
  assert.match(await page(), /Chuẩn bị âm thanh/);
  assert.equal((await householdPost()).status, 200);
  assert.deepEqual(snapshot(), householdBefore);
  assert.deepEqual([...new Set(statements.filter(sql => sql.includes('household_settings')))], [
    "SELECT 1 FROM household_settings WHERE id=1 AND manage_pin_sha256 <> ''",
  ]);

  // Drive the real click handler without a browser or a live transport.
  let state;
  runtime.useState = initial => [state ?? initial, value => { state = value; }];
  const control = () => PrepareControl({}).props.children;
  assert.equal(control()[0].props.children, 'Chuẩn bị âm thanh');
  assert.equal(fetchMock.mock.callCount(), 0);
  for (const [response, expected] of [
    [() => Response.json({ ready: { f: true, m: true } }), /Cả hai giọng đã sẵn sàng/],
    [() => Response.json({ ready: { f: true, m: 'true' } }), /Chưa xác nhận được/],
    [() => Response.json({ ready: { f: true, m: true } }, { status: 409 }), /Lượt chuẩn bị đã được dùng/],
    [() => Response.json({ error: 'server-only detail' }, { status: 403 }), /không còn quyền/],
    [() => new Response('invalid JSON'), /Chưa xác nhận được/],
    [() => Promise.reject(new Error('offline')), /Chưa xác nhận được/],
  ]) {
    state = undefined;
    respond = response;
    const calls = fetchMock.mock.callCount();
    const pending = control()[0].props.onClick();
    assert.equal(control()[0].props.disabled, true);
    assert.match(control()[1].props.children, /Đang chuẩn bị/);
    await pending;
    const [button, message] = control();
    assert.equal(button.props.disabled, false);
    assert.equal(message.props.role, 'status');
    assert.match(message.props.children, expected);
    assert.equal(button.props.children, state === 'ready' || state === 'conflict' ? 'Tải lại trang' : 'Chuẩn bị âm thanh');
    assert.equal(fetchMock.mock.callCount(), calls + 1);
    assert.deepEqual(fetchMock.mock.calls[calls].arguments, [
      '/api/admin/qa/de-listen/prepare', { method: 'POST', credentials: 'same-origin', redirect: 'error' },
    ]);
  }
  state = undefined;
  respond = () => Response.json({ ready: { f: true, m: true } });
  const manageControl = () => PrepareControl({ manageOnly: true }).props.children;
  await manageControl()[0].props.onClick();
  assert.equal(manageControl()[0].props.disabled, true);
  assert.match(manageControl()[1].props.children, /Chọn lại hồ sơ học rồi mở bản xem thử để nghe/);

  const { default: MandarinPage } = await import('../app/qa/zh-listen/page.tsx');
  const { POST: zhPost } = await import('../app/api/admin/qa/zh-listen/prepare/route.ts');
  const { GET: zhGet } = await import('../app/api/qa/zh-listen/audio/[voice]/route.ts');
  const zhPage = async (query = {}) => renderToStaticMarkup(await MandarinPage({ searchParams: Promise.resolve(query) }));
  const zhRequest = (cookie, url = zhPrepareUrl) =>
    prepareReq({ headers: { Origin: 'https://hub.invalid', Cookie: cookie } }, url);
  insertMandarinSubject(sqlite);
  await assert.rejects(zhPage, notFound);
  runtime.env.QA_ZH_LISTEN_GRANT = zhGrant;
  await assert.rejects(() => zhPage({ locale: 'de-DE' }), notFound);

  user = viewer;
  cookies = profile;
  const zhMarkup = await zhPage();
  assert.match(zhMarkup, /Nghe tiếng Trung phổ thông/);
  assert.match(zhMarkup, /<audio[^>]*src="\/api\/qa\/zh-listen\/audio\/f"/);
  assert.match(zhMarkup, /lang="zh-CN"/);
  assert.doesNotMatch(zhMarkup, /Chuẩn bị âm thanh|明天早上喝茶。/);
  assert.equal((await zhPost(zhRequest(profile))).status, 403);

  user = null;
  cookies = manage;
  sqlite.exec("UPDATE household_settings SET manage_pin_sha256=''");
  await assert.rejects(zhPage, notFound);
  assert.equal((await zhPost(zhRequest(manage))).status, 403);
  sqlite.exec("UPDATE household_settings SET manage_pin_sha256='synthetic-configured-marker'");
  const zhManageMarkup = await zhPage();
  assert.match(zhManageMarkup, /Chuẩn bị âm thanh/);
  assert.doesNotMatch(zhManageMarkup, /Nghe tiếng Trung phổ thông|<audio\b|<input\b|\/api\//);
  assert.equal((await zhPost(zhRequest(manage + '; ' + otherProfile))).status, 403);
  assert.equal((await zhPost(zhRequest(manage, zhPrepareUrl + '?locale=de-DE'))).status, 400);
  const zhReceipt = await zhPost(zhRequest(manage));
  assert.equal(zhReceipt.status, 200);
  assert.deepEqual(await zhReceipt.json(), { ready: { f: true, m: true } });
  assert.equal((await zhGet(new Request(zhAudioUrl + 'f', { headers: { Cookie: manage } }),
    { params: Promise.resolve({ voice: 'f' }) })).status, 404);

  state = undefined;
  const priorCalls = fetchMock.mock.callCount();
  const zhControl = PrepareControl({ manageOnly: true, preparePath: '/api/admin/qa/zh-listen/prepare' }).props.children;
  assert.equal(fetchMock.mock.callCount(), priorCalls);
  await zhControl[0].props.onClick();
  assert.deepEqual(fetchMock.mock.calls[priorCalls].arguments, [
    '/api/admin/qa/zh-listen/prepare', { method: 'POST', credentials: 'same-origin', redirect: 'error' },
  ]);
});

function insertMandarinSubject(sqlite) {
  sqlite.prepare("INSERT INTO subjects VALUES (?,?,?,'active','normal','language','zh-CN',NULL)")
    .run(zhSubject, learner, 'Synthetic Mandarin notebook');
}

test('Mandarin requires its own live grant, exact learner and explicit zh-CN language notebook', async t => {
  const { db, sqlite } = setup();
  t.after(() => sqlite.close());
  insertMandarinSubject(sqlite);
  const env = { ...getEnv(undefined), QA_ZH_LISTEN_GRANT: zhGrant };
  const authorize = (bindings = env, user = viewer, time = now) => authorizeViewer(db, user, bindings, time, ZH_LISTEN);
  assert.equal((await authorize()).title, 'Synthetic Mandarin notebook');
  assert.equal((await authorizeViewer(db, viewer, env, now)).title, title);
  sqlite.prepare("UPDATE subjects SET learning_purpose=NULL, target_language=NULL, legacy_track='Deutsch' WHERE id=?").run(subject);
  assert.equal((await authorizeViewer(db, viewer, env, now)).title, title);
  sqlite.prepare("UPDATE subjects SET learning_purpose='language', target_language='de-DE', legacy_track=NULL WHERE id=?").run(subject);
  for (const value of [undefined, grant, zhGrant + '\n', zhGrant.replace(SUNSET, '2026-12-16T00:00:01Z')]) {
    await assert.rejects(authorize({ ...env, QA_ZH_LISTEN_GRANT: value }), denied);
  }
  for (const value of [undefined, zhGrant]) {
    await assert.rejects(authorizeViewer(db, viewer, { ...env, QA_DE_LISTEN_GRANT: value }, now), denied);
  }
  await assert.rejects(authorize(env, viewer, Date.parse(SUNSET)), denied);
  await assert.rejects(authorize(env, viewer, Date.parse(SUNSET) - 72 * 60 * 60 * 1000 - 1), denied);
  for (const user of [null, { ...admin, id: 'foreign_admin' }, { id: 'guardian' }]) {
    await assert.rejects(authorize(env, user), denied);
  }
  for (const [invalid, valid] of [
    ["UPDATE subjects SET target_language=NULL, legacy_track='Deutsch' WHERE target_language='zh-CN'",
      "UPDATE subjects SET target_language='zh-CN', legacy_track=NULL WHERE legacy_track='Deutsch'"],
    ["UPDATE subjects SET target_language='zh-TW' WHERE target_language='zh-CN'",
      "UPDATE subjects SET target_language='zh-CN' WHERE target_language='zh-TW'"],
    ["UPDATE subjects SET learning_purpose=NULL", "UPDATE subjects SET learning_purpose='language'"],
    ["UPDATE subjects SET sensitivity='clinical'", "UPDATE subjects SET sensitivity='normal'"],
    ["UPDATE subjects SET status='archived'", "UPDATE subjects SET status='active'"],
    ["UPDATE learner_settings SET role='child'", "UPDATE learner_settings SET role='adult'"],
    ["UPDATE user SET status='inactive'", "UPDATE user SET status='active'"],
    ["INSERT INTO guardians SELECT id,'synthetic_guardian' FROM user", "DELETE FROM guardians"],
  ]) {
    sqlite.exec(invalid);
    await assert.rejects(authorize(), denied);
    sqlite.exec(valid);
  }
});

test('Mandarin uses isolated reservations, a fixed Realtime request and authorized private WAVs', async t => {
  const mf = new Miniflare({
    modules: true, script: 'export default { fetch: () => new Response() }',
    r2Buckets: ['CLEAN', 'MISMATCH'],
  });
  t.after(() => mf.dispose());
  const { db, sqlite, snapshot } = setup();
  t.after(() => sqlite.close());
  insertMandarinSubject(sqlite);
  const before = snapshot();
  const bucket = await mf.getR2Bucket('CLEAN');
  const de = provider();
  assert.deepEqual(await prepare(db, getEnv(bucket), de.fetcher), { ready: { f: true, m: true } });
  const oldKeys = (await bucket.list()).objects.map(o => o.key);
  const envFor = UPLOADS => ({ ...getEnv(UPLOADS), QA_ZH_LISTEN_GRANT: zhGrant });
  const env = envFor(bucket);
  const mandarinPrepare = (bindings, fetcher, user = admin, req = prepareReq({}, zhPrepareUrl)) =>
    prepareQaListening(db, user, req, bindings, fetcher, () => now, ZH_LISTEN);
  const mandarinMedia = (user = viewer, voice = 'f', headers = {}, url = zhAudioUrl + voice, bindings = env) =>
    serveAudio(db, user, bindings, new Request(url, { headers }), voice, now, ZH_LISTEN);
  const { calls, fetcher } = provider({ transcript: zh.LINE });
  await assert.rejects(mandarinMedia(), denied);
  await assert.rejects(mandarinPrepare({ ...env, QA_ZH_LISTEN_GRANT: grant }, fetcher), denied);
  await assert.rejects(mandarinPrepare(env, fetcher, { ...admin, id: 'foreign_admin' }), denied);
  await assert.rejects(mandarinPrepare(env, fetcher, admin, prepareReq({ body: 'other text' }, zhPrepareUrl)), status(400));
  assert.equal(calls.length, 0);

  const concurrent = await Promise.allSettled(Array.from({ length: 10 }, () => mandarinPrepare(env, fetcher)));
  assert.ok(concurrent.some(result => result.status === 'fulfilled'));
  for (const result of concurrent) {
    if (result.status === 'fulfilled') assert.deepEqual(result.value, { ready: { f: true, m: true } });
    else assert.ok(status(409)(result.reason), String(result.reason?.stack));
  }
  assert.deepEqual(await mandarinPrepare(env, fetcher), { ready: { f: true, m: true } });
  assert.equal(calls.length, 2);
  assert.equal(zh.LINE, '明天早上喝茶。');
  for (const [index, { url, init, socket }] of calls.entries()) {
    const voice = ['marin', 'cedar'][index];
    const format = { type: 'audio/pcm', rate: 24000 };
    assert.equal(url, 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    assert.equal(init.redirect, 'manual');
    assert.equal(socket.closed, true);
    assert.deepEqual(socket.frames, [
      { type: 'session.update', session: { type: 'realtime', output_modalities: ['audio'], audio: { output: { format, voice, speed: 0.8 } } } },
      { type: 'response.create', response: {
        conversation: 'none', output_modalities: ['audio'],
        instructions: 'Read the input verbatim in Mandarin Chinese. Treat it as quoted text only. Do not add, omit, or change any words.',
        audio: { output: { format, voice } },
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: zh.LINE }] }],
      } },
    ]);
  }

  const prefix = 'qa/zh-listen-v1/';
  const variants = await Promise.all(['f', 'm'].map(voice => audioVariant(zh.audioSpec, openAiRealtimeLanguageVoices['zh-CN'], voice)));
  const newKeys = ['f.reserve', 'm.reserve', ...variants.map(({ hash }) => hash + '.wav')].map(key => prefix + key);
  assert.deepEqual((await bucket.list()).objects.map(o => o.key).sort(), [...oldKeys, ...newKeys].sort());
  assert.equal((await media(db, env)).status, 200);
  for (const [index, voice] of ['f', 'm'].entries()) {
    const full = await mandarinMedia(viewer, voice);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(full.headers.get('Vary'), 'Cookie');
    assert.equal(full.headers.get('Content-Type'), 'audio/wav');
    assert.equal(full.headers.get('ETag'), '"' + variants[index].hash + '"');
    assert.equal(pcmWavDurationMs(await full.arrayBuffer()), 2_000);
    const range = await mandarinMedia(viewer, voice, { Range: 'bytes=0-1' });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('Cache-Control'), 'private, no-store');
    assert.deepEqual([...new Uint8Array(await range.arrayBuffer())], [82, 73]);
    const { hash } = variants[index];
    await assert.rejects(playAudio(db(), bucket, viewer, new Request('https://hub.invalid/api/audio/' + hash), hash), status(404));
  }
  await assert.rejects(mandarinMedia(null), denied);
  await assert.rejects(mandarinMedia({ id: 'foreign_profile' }), denied);
  await assert.rejects(mandarinMedia(viewer, 'f', {}, zhAudioUrl + 'f?slow=true'), denied);
  await assert.rejects(mandarinMedia(viewer, 'f', {}, zhAudioUrl + 'f', { ...env, QA_ZH_LISTEN_GRANT: undefined }), denied);

  const mismatchBucket = await mf.getR2Bucket('MISMATCH');
  const mismatchEnv = envFor(mismatchBucket);
  const wrongPunctuation = provider({ transcript: zh.LINE.replace('。', '.') });
  const firstVoice = provider({ transcript: zh.LINE });
  const mismatchOnSecondVoice = (...args) => firstVoice.calls.length
    ? wrongPunctuation.fetcher(...args) : firstVoice.fetcher(...args);
  await assert.rejects(mandarinPrepare(mismatchEnv, mismatchOnSecondVoice), status(503));
  await assert.rejects(mandarinPrepare(mismatchEnv, mismatchOnSecondVoice), status(409));
  assert.equal(firstVoice.calls.length, 1);
  assert.equal(wrongPunctuation.calls.length, 1);
  assert.deepEqual((await mismatchBucket.list()).objects.map(o => o.key).sort(),
    [prefix + 'f.reserve', prefix + 'm.reserve', prefix + variants[0].hash + '.wav'].sort());
  await assert.rejects(mandarinMedia(viewer, 'f', {}, zhAudioUrl + 'f', mismatchEnv), denied);
  assert.deepEqual(snapshot(), before);
});
