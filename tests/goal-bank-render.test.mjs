import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { goalBankRenderRoute } from '../lib/qa/goal-bank-render.ts';
import { signValue } from '../lib/household.ts';
import { pcmWavDurationMs } from '../lib/audio/wav.ts';

const now = Date.parse('2026-12-09T12:00:00Z');
const version = 'goal-listen-render-v1';
const grant = version + ':2026-12-09T12:30:00Z';
const prefix = 'qa/' + version + '/';
const bundleKey = prefix + 'bundle.json';
const reservation = prefix + 'reserved';
const origin = 'https://hub.invalid';
const path = '/api/admin/qa/goal-bank-render';
const page = '/qa/goal-bank-render';
const secret = 'fixture-only-secret-with-at-least-32-characters';
const manage = 'lh_manage=' + await signValue(secret, String(now / 1000 + 3600));
const house = 'lh_house=' + await signValue(secret, 'house:' + (Date.now() + 3600_000));
const profile = 'lh_profile=' + await signValue(secret, 'demo-learner');
const pinQuery = "SELECT 1 FROM household_settings WHERE id=1 AND manage_pin_sha256 <> ''";
const env = { HOUSEHOLD_GATE: 'passphrase', PROFILE_COOKIE_SECRET: secret, GOAL_LISTEN_RENDER_GRANT: grant,
  OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'synthetic-only' };
const req = (url = path, init = {}) => new Request(origin + url, {
  method: 'POST', headers: { Origin: origin, Cookie: manage }, ...init,
});
const text = [
  ['Guten Morgen! Haben Sie noch Vollkornbrötchen?', 'Ja, wir haben noch zwei.',
    'Ich nehme beide. Kann ich mit Karte zahlen?', 'Ja, das geht.'],
  ['你好，我想要一杯热茶。', '好的。您在这儿喝，还是带走？', '在这儿喝。请问洗手间在哪儿？', '就在楼梯旁边。'],
];

// Runs in Node and in a Workerd fixture. No network or provider credentials.
function fakeProvider(calls, mode, beforeEvent) {
  return async (url, init) => {
    const ix = calls.length;
    const call = { url, auth: init.headers.Authorization, redirect: init.redirect, sent: [], closed: false };
    calls.push(call);
    let listen;
    const emit = event => queueMicrotask(() => {
      beforeEvent?.(event, ix);
      listen?.({ data: JSON.stringify(event) });
    });
    const socket = {
      addEventListener(type, cb) { if (type === 'message') listen = cb; },
      removeEventListener(type) { if (type === 'message') listen = undefined; },
      close() { call.closed = true; },
      accept() { emit({ type: 'session.created' }); },
      send(data) {
        const msg = JSON.parse(data);
        call.sent.push(msg);
        if (msg.type === 'session.update') {
          emit({ type: 'session.updated', session: msg.session });
          return;
        }
        const stream = { response_id: 'r', item_id: 'i', output_index: 0, content_index: 0 };
        const wrong = ix === 8;
        const pcm = mode === 'long' && wrong ? Buffer.alloc(480_002) : Buffer.from([mode === 'same' ? 1 : ix + 1, 0]);
        emit({ type: 'response.created', response: { id: 'r' } });
        emit({ type: 'response.output_audio.delta', ...stream, delta: pcm.toString('base64') });
        if (mode !== 'partial' || !wrong) emit({ type: 'response.output_audio.done', ...stream });
        emit({ type: 'response.output_audio_transcript.done', ...stream,
          transcript: mode === 'transcript' && wrong ? 'Wrong' : msg.response.input[0].content[0].text });
        emit({ type: 'response.done', response: { id: 'r', status: 'completed',
          ...(ix % 2 === 0 && { audio: { output: {
            voice: mode === 'voice' && wrong ? 'cedar' : msg.response.audio.output.voice,
          } } }),
          usage: mode === 'missing-usage' && wrong ? null : { output_tokens: mode === 'usage' && wrong ? 257 : 256 } } });
      },
    };
    return { status: 101, webSocket: socket };
  };
}

function fixtureDb(first = 1, queries = []) {
  return { prepare(sql) {
    queries.push(sql);
    assert.equal(sql, pinQuery);
    return { bind(...args) {
      assert.deepEqual(args, []);
      return { first: async () => first };
    } };
  } };
}

test('invalid management, scope, request input and methods never write or dial', async () => {
  const calls = [], queries = [];
  const runtime = { ...env, DB: fixtureDb(1, queries), UPLOADS: { head() { assert.fail('R2 read'); } } };
  const cookie = (value, extra) => ({ Cookie: value, Origin: origin, ...extra });
  for (const [request, overrides, canCheckPin] of [
    [req(), { GOAL_LISTEN_RENDER_GRANT: undefined }], [req(), { HOUSEHOLD_GATE: undefined }],
    [req(), { GOAL_LISTEN_RENDER_GRANT: grant + '\n' }],
    [req(), { GOAL_LISTEN_RENDER_GRANT: version + ':2026-12-09T12:30:00.001Z' }],
    [req(), { GOAL_LISTEN_RENDER_GRANT: version + ':2026-12-09T12:00:00Z' }],
    [req(), { GOAL_LISTEN_RENDER_GRANT: 'other:' + grant.split(':').slice(1).join(':') }],
    [req(path, { headers: cookie('lh_manage=forged') }), {}],
    [req(path, { headers: cookie(manage + '; ' + profile) }), {}],
    [req(path, { headers: { Cookie: manage } }), {}],
    [req(path, { headers: cookie(manage, { Origin: 'https://other.invalid' }) }), {}],
    [req(path + '?'), {}], [req(path + '?locale=de-DE'), {}], [req(page + '?', { method: 'GET' }), {}],
    [req(path, { method: 'GET' }), {}], [req(page), {}],
    [req(path, { body: ' ' }), {}, true], [req(path, { body: new Uint8Array([0]) }), {}, true],
    [req(path, { headers: cookie(manage, { 'Content-Length': '1' }) }), {}, true],
    [req(), { DB: fixtureDb(null) }, true],
  ]) {
    queries.length = 0;
    assert.equal((await goalBankRenderRoute(request, { ...runtime, ...overrides }, fakeProvider(calls), () => now)).status, 404);
    if (!canCheckPin) assert.deepEqual(queries, []);
  }
  assert.equal((await goalBankRenderRoute(req(), {
    ...runtime, GOAL_LISTEN_RENDER_GRANT: version + ':2026-12-16T00:00:00.001Z',
  }, fakeProvider(calls), () => Date.parse('2026-12-15T23:59:59Z'))).status, 404);
  assert.deepEqual(calls, []);
});

test('a clock fault after admission closes the request before reservation even if the clock recovers', async () => {
  for (const bad of [NaN, -Infinity, Infinity, -1, now - 1, now + 30 * 60_000]) {
    let reads = 0;
    let writes = 0;
    let beforeReserve = false;
    const clock = () => beforeReserve && ++reads === 1 ? bad : now;
    const calls = [];
    const runtime = { ...env, DB: fixtureDb(), UPLOADS: {
      head() { beforeReserve = true; return null; },
      put() { writes++; return null; },
    } };
    const response = await goalBankRenderRoute(req(), runtime, fakeProvider(calls), clock);
    assert.equal(response.status, 404, String(bad));
    assert.equal(reads, 1, 'closed gate does not read a recovered clock');
    assert.equal(writes, 0);
    assert.deepEqual(calls, []);
  }
});

test('one reservation serializes concurrent POSTs and holds on wrong, partial, costly or identical audio', async t => {
  const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response(null) } }',
    r2Buckets: ['OK', 'PARTIAL', 'USAGE', 'MISSING_USAGE', 'LONG', 'SAME', 'TRANSCRIPT', 'VOICE',
      'UNCERTAIN', 'EXPIRE', 'BAD_CREATED', 'BAD_UPDATED', 'BAD_DONE', 'BAD_PUBLISH', 'FAILED_WRITE', 'CONFLICT'] });
  t.after(() => mf.dispose());
  const bucket = await mf.getR2Bucket('OK');
  const runtime = { ...env, DB: fixtureDb(), UPLOADS: bucket };
  const calls = [];
  const provider = fakeProvider(calls);
  let start, release;
  const started = new Promise(resolve => { start = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const run = (runtime, fetcher = provider, clock = () => now) => goalBankRenderRoute(req(), runtime, fetcher, clock);

  assert.equal((await run({ ...runtime, OPENAI_ENABLED: 'TRUE' })).status, 503);
  assert.deepEqual((await bucket.list()).objects, []);
  const winner = run(runtime, async (...args) => {
    if (!calls.length) {
      assert.ok(await bucket.head(reservation));
      start();
      await held;
    }
    return provider(...args);
  });
  await started;
  assert.equal(await bucket.head(bundleKey), null);
  const losers = await Promise.all([run(runtime), run(runtime), run(runtime)]);
  assert.deepEqual(losers.map(r => r.status), [409, 409, 409]);
  release();
  assert.deepEqual(await (await winner).json(), { ready: true, variants: 4 });
  assert.equal(calls.length, 16);
  const expectedWavs = [];
  for (const [ix, call] of calls.entries()) {
    assert.equal(call.url, 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    assert.equal(call.auth, 'Bearer synthetic-only');
    assert.equal(call.redirect, 'manual');
    assert.equal(call.closed, true);
    assert.equal(call.sent.length, 2);
    const [session, send] = call.sent;
    const localeIndex = Math.floor(ix / 8);
    const variantIndex = Math.floor(ix / 4) % 2;
    const turn = ix % 4;
    const voice = ['marin', 'cedar'][(variantIndex + turn) % 2];
    assert.deepEqual(session.session.audio, { input: { turn_detection: null },
      output: { format: { type: 'audio/pcm', rate: 24000 }, voice, speed: 0.8 } });
    assert.equal(send.type, 'response.create');
    assert.equal(send.response.max_output_tokens, 256);
    assert.equal(send.response.conversation, 'none');
    assert.match(send.response.instructions, localeIndex === 0 ? /German/ : /Mandarin Chinese/);
    assert.deepEqual(send.response.input, [{ type: 'message', role: 'user',
      content: [{ type: 'input_text', text: text[localeIndex][turn] }] }]);
    if (turn === 0) expectedWavs.push(ix + 1);
  }
  assert.deepEqual((await bucket.list()).objects.map(o => o.key).sort(), [bundleKey, reservation]);
  const stored = await bucket.get(bundleKey);
  const body = await stored.text();
  assert.equal(Buffer.from(stored.checksums.sha256).toString('hex'), createHash('sha256').update(body).digest('hex'));
  const bundle = JSON.parse(body);
  assert.equal(bundle.responses, 16);
  assert.deepEqual(bundle.variants.map(v => [v.entry, v.variant]), [
    ['de-bakery-v1', 'f'], ['de-bakery-v1', 'm'], ['zh-cafe-v1', 'f'], ['zh-cafe-v1', 'm'],
  ]);
  for (const [ix, variant] of bundle.variants.entries()) {
    const bytes = Buffer.from(variant.wavBase64, 'base64');
    assert.equal(bytes.length, variant.bytes);
    assert.equal(pcmWavDurationMs(Uint8Array.from(bytes).buffer), variant.durationMs);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), variant.sha256);
    assert.deepEqual([0, 1, 2, 3].map(turn => bytes[44 + turn * 19202]), [0, 1, 2, 3].map(n => expectedWavs[ix] + n));
  }
  assert.equal((await run({ ...runtime, OPENAI_ENABLED: undefined, OPENAI_API_KEY: undefined })).status, 200);
  assert.equal(calls.length, 16);

  for (const mode of ['partial', 'usage', 'missing-usage', 'long', 'same', 'transcript', 'voice']) {
    const target = await mf.getR2Bucket(mode.toUpperCase().replace('-', '_'));
    const options = { ...runtime, UPLOADS: target };
    const seen = [];
    assert.equal((await run(options, fakeProvider(seen, mode))).status, 503, mode);
    assert.equal(seen.length, mode === 'same' ? 8 : 9);
    assert.deepEqual((await target.list()).objects.map(o => o.key), [reservation]);
    assert.equal((await run(options, fakeProvider(seen))).status, 409);
    assert.equal(seen.length, mode === 'same' ? 8 : 9);
  }
  for (const [bucketName, phase, bad, callCount, responses, validReads] of [
    ['EXPIRE', 'session.updated', now + 30 * 60_000, 1, 0, 0],
    ['BAD_CREATED', 'session.created', NaN, 1, 0, 0],
    ['BAD_UPDATED', 'session.updated', -Infinity, 1, 0, 0],
    ['BAD_DONE', 'response.done', NaN, 1, 1, 0],
    ['BAD_PUBLISH', 'response.done', now - 1, 16, 16, 1],
  ]) {
    const target = await mf.getR2Bucket(bucketName);
    let remainingReads = Infinity;
    const seen = [];
    const dial = fakeProvider(seen, undefined, (event, i) => {
      if (event.type === phase && i === callCount - 1) remainingReads = validReads;
    });
    const clock = () => remainingReads-- === 0 ? bad : now;
    const options = { ...runtime, UPLOADS: target };
    assert.equal((await run(options, dial, clock)).status, 404, bucketName);
    assert.equal(seen.length, callCount);
    assert.equal(seen.flatMap(call => call.sent).filter(event => event.type === 'response.create').length, responses);
    if (phase === 'session.created') assert.deepEqual(seen[0].sent, []);
    assert.ok(seen.every(call => call.closed));
    assert.deepEqual((await target.list()).objects.map(o => o.key), [reservation]);
    assert.equal((await run(options, dial)).status, 409);
    assert.equal(seen.length, callCount);
  }

  for (const [name, expected] of [['UNCERTAIN', 200], ['FAILED_WRITE', 503], ['CONFLICT', 409]]) {
    const target = await mf.getR2Bucket(name);
    let writes = 0;
    const intercepted = {
      head: key => target.head(key),
      async put(key, value, options) {
        if (key === reservation) return target.put(key, value, options);
        writes++;
        if (name === 'CONFLICT') {
          await target.put(key, 'other');
          return target.put(key, value, options);
        }
        if (name === 'UNCERTAIN') await target.put(key, value, options);
        throw Error('Lost R2 response');
      },
    };
    const seen = [];
    assert.equal((await run({ ...runtime, UPLOADS: intercepted }, fakeProvider(seen))).status, expected);
    assert.equal((await run({ ...runtime, UPLOADS: intercepted }, fakeProvider(seen))).status, expected === 503 ? 409 : expected);
    assert.equal(writes, 1);
    assert.equal(seen.length, 16);
  }
});

test('Workerd signed-management UI and POST use private storage, and a one-byte recipe change stops before reservation', async t => {
  for (const altered of [false, true]) {
    const source = `
      import { Buffer } from 'node:buffer';
      import { householdGuard } from './lib/household.ts';
      import { goalBankRenderRoute } from './lib/qa/goal-bank-render.ts';
      ${fakeProvider.toString()}
      const calls = [];
      export default { async fetch(req, env) {
        const guard = await householdGuard(req, env);
        if (guard) return guard;
        return await goalBankRenderRoute(req, env, fakeProvider(calls), () => ${now}) ?? new Response(null, {status: 404});
      } };
    `;
    const built = await build({ stdin: { contents: source, resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts' },
      bundle: true, format: 'esm', write: false, platform: 'neutral', mainFields: ['module', 'main'], external: ['node:buffer'],
      plugins: altered ? [{ name: 'changed-recipe', setup(builder) {
        builder.onLoad({ filter: /goal-listen-bank\.ts$/ }, async ({ path }) => ({
          contents: (await readFile(path, 'utf8')).replace('Ja, das geht.', 'Ja, das geht!'), loader: 'ts',
        }));
      } }] : [],
    });
    const mf = new Miniflare({ modules: true, script: built.outputFiles[0].text, compatibilityDate: '2026-05-15',
      compatibilityFlags: ['nodejs_compat'], bindings: env, d1Databases: ['DB'], r2Buckets: ['UPLOADS'] });
    t.after(() => mf.dispose());
    const db = await mf.getD1Database('DB');
    await db.exec("CREATE TABLE household_settings (id INTEGER PRIMARY KEY, manage_pin_sha256 TEXT);");
    await db.exec("INSERT INTO household_settings VALUES (1, 'fixture-pin');");
    const headers = { Cookie: house + '; ' + manage, Origin: origin };
    const ui = await mf.dispatchFetch(origin + page, { headers });
    assert.equal(ui.status, 200);
    assert.match(ui.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
    assert.match(await ui.text(), /Tạo gói âm thanh/);
    const bucket = await mf.getR2Bucket('UPLOADS');
    assert.deepEqual((await bucket.list()).objects, []);
    assert.equal((await mf.dispatchFetch(origin + path, { method: 'POST', headers: { ...headers,
      Cookie: headers.Cookie + '; ' + profile } })).status, 404);
    assert.equal((await mf.dispatchFetch(origin + path, { method: 'POST', headers })).status, altered ? 503 : 200);
    assert.deepEqual((await bucket.list()).objects.map(o => o.key).sort(), altered ? [] : [bundleKey, reservation]);
    assert.equal((await mf.dispatchFetch(origin + '/' + bundleKey, { headers })).status, 404);
  }
});
