import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { resolveGoalListenAssets, selectGoalListenAssets } from '../lib/audio/goal-listen-assets.ts';
import { goalListenBank } from '../lib/audio/goal-listen-bank.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { MAX_PCM_WAV_BYTES, pcmWav } from '../lib/audio/wav.ts';
import { memoryDb } from './d1-adapter.mjs';

const voices = { f: 'openai:gpt-realtime-2.1-mini:marin', m: 'openai:gpt-realtime-2.1-mini:cedar' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  const insert = db.sqlite.prepare(`INSERT INTO audio_assets
    (hash, r2_key, lang, rate, voices, bytes, duration_ms, created_job_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'local-fixture', '2026-12-09')`);
  const objects = new Map();
  const assets = {};
  const entries = {};
  for (const [index, entry] of goalListenBank.entries()) {
    const pair = {};
    for (const [variant, sample, duration] of [['f', 1, 200], ['m', 2, 300]]) {
      const expected = await audioVariant(entry.audio, voices, variant);
      const key = 'audio/' + expected.hash + '.wav';
      const bytes = new Uint8Array(pcmWav([new Uint8Array(48 * duration).fill(index * 2 + sample)]));
      const metadata = { key, size: bytes.length, etag: 'etag-' + key, version: 'v1', httpMetadata: { contentType: 'audio/wav' } };
      insert.run(expected.hash, key, entry.audio.lang, entry.audio.rate, JSON.stringify(expected.voices), bytes.length, duration);
      const asset = { metadata, bytes, duration, hash: expected.hash };
      objects.set(key, asset);
      pair[variant] = asset;
    }
    assets[entry.id] = pair;
    entries[entry.id] = { f: sha(pair.f.bytes), m: sha(pair.m.bytes) };
  }

  const calls = [];
  const privateBucket = {
    async head(key) {
      calls.push(['head', key]);
      return objects.get(key)?.metadata ?? null;
    },
    async get(key, options) {
      calls.push(['get', key]);
      const object = objects.get(key);
      if (!object) return null;
      assert.deepEqual(options, { onlyIf: { etagMatches: 'etag-' + key } });
      if (options.onlyIf.etagMatches !== object.metadata.etag) return object.metadata;
      return {
        ...object.metadata,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(object.bytes.subarray(0, 44));
            controller.enqueue(object.bytes.subarray(44));
            controller.close();
          },
        }),
      };
    },
  };
  const manifest = { version: 1, entries };
  const bindings = { UPLOADS: privateBucket, GOAL_LISTEN_AUDIO_MANIFEST: JSON.stringify(manifest) };
  return { db, bindings, manifest, objects, assets, calls, select: locale => selectGoalListenAssets(db, bindings, locale) };
}

test('verifies a single canonical option per eligible locale with exact read proofs', async t => {
  const { db, bindings, assets, select, calls, manifest } = await fixture(t);
  const changes = () => db.sqlite.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  for (const [locale, id] of [['de-DE', 'de-bakery-v1'], ['zh-CN', 'zh-cafe-v1']]) {
    const pair = await select(locale);
    assert.equal(pair.entry, goalListenBank.find(entry => entry.id === id));
    assert.deepEqual(pair.pin, {
      id, entrySha256: pair.entry.sha256, manifestVersion: 1,
      manifestSha256: pair.pin.manifestSha256,
    });
    assert.match(pair.pin.manifestSha256, /^[a-f0-9]{64}$/);
    assert.equal(pair.durationMs, 300);
    for (const variant of ['f', 'm']) {
      const { row, byteSha256, etag, version } = pair[variant];
      const { metadata, hash, duration } = assets[id][variant];
      assert.deepEqual(row, {
        hash, r2_key: metadata.key, lang: locale, rate: pair.entry.audio.rate, bytes: metadata.size, duration_ms: duration,
        voices: JSON.stringify(variant === 'f' ? [voices.f, voices.m] : [voices.m, voices.f]),
      });
      assert.equal(byteSha256, manifest.entries[id][variant]);
      assert.equal(etag, metadata.etag);
      assert.equal(version, metadata.version);
    }
    const audio = structuredClone(pair.entry.audio);
    assert.deepEqual(await resolveGoalListenAssets(db, bindings, { locale, pin: pair.pin, audio }), pair);
    const { f, m } = assets[id];
    const expected = [['head', f.metadata.key], ['get', f.metadata.key], ['head', m.metadata.key], ['get', m.metadata.key]];
    assert.deepEqual(calls.splice(0), [...expected, ...expected]);
  }
  assert.equal(changes(), before);
});

test('rejects invalid manifest data before storage reads', async t => {
  const { manifest } = await fixture(t);
  const [id, digests] = Object.entries(manifest.entries)[0];
  const valid = JSON.stringify({ version: 1, entries: { [id]: digests } });
  const cases = [
    undefined, '', '{', '[]', '{}', valid + ' '.repeat(1024),
    valid.replace('"version":1', '"version":1,"version":1'),
    valid.replace('"f":', '"f":"shadowed","f":'),
    ...[
      { ...manifest, extra: true }, { ...manifest, version: 2 },
      { ...manifest, version: '1' }, { ...manifest, entries: [] }, { ...manifest, entries: {} },
      ...[
        { unknown: digests }, { [id.toUpperCase()]: digests }, { [id]: { f: digests.f } },
        { [id]: { ...digests, x: digests.m } }, { [id]: { f: digests.f, m: digests.f } },
        { [id]: { ...digests, m: digests.m + '\n' } }, { [id]: { ...digests, m: 'not-a-digest' } },
        { [id]: { ...digests, m: 123 } },
      ].map(entries => ({ version: 1, entries })),
    ].map(value => JSON.stringify(value)),
  ];
  const unreadable = { prepare() { assert.fail('manifest should fail before D1'); } };
  for (const raw of cases) {
    assert.equal(await selectGoalListenAssets(unreadable, { UPLOADS: {}, GOAL_LISTEN_AUDIO_MANIFEST: raw }, 'de-DE'), null, raw);
  }
  assert.equal(await selectGoalListenAssets(unreadable, { GOAL_LISTEN_AUDIO_MANIFEST: valid }, 'de-DE'), null);
  assert.equal(await selectGoalListenAssets(unreadable, { UPLOADS: {}, GOAL_LISTEN_AUDIO_MANIFEST: valid }, 'zh-CN'), null);
});

test('rejects unpinned or changed raw audio and changed manifest before D1', async t => {
  const { bindings, manifest, select } = await fixture(t);
  const proof = await select('de-DE');
  const target = { locale: 'de-DE', pin: proof.pin, audio: proof.entry.audio };
  const unreadable = { prepare() { assert.fail('pin should fail before D1'); } };
  for (const audio of [
    { ...target.audio, rate: target.audio.rate === 0.8 ? 0.9 : 0.8 },
    { ...target.audio, maxPlays: 3 },
    { ...target.audio, transcript: 'never' },
    { ...target.audio, extra: 'x' },
    { ...target.audio, lines: [...target.audio.lines].reverse() },
    { ...target.audio, lines: target.audio.lines.map(line => ({ ...line, text: line.text + ' ' })) },
    goalListenBank[1].audio,
  ]) assert.equal(await resolveGoalListenAssets(unreadable, bindings, { ...target, audio }), null);

  for (const pin of [
    { ...target.pin, manifestVersion: 2 },
    { ...target.pin, manifestSha256: '0'.repeat(64) },
    { ...target.pin, entrySha256: '0'.repeat(64) },
    { ...target.pin, id: goalListenBank[1].id },
  ]) assert.equal(await resolveGoalListenAssets(unreadable, bindings, { ...target, pin }), null);
  assert.equal(await resolveGoalListenAssets(unreadable, bindings, { ...target, locale: 'zh-CN' }), null);
  delete manifest.entries[goalListenBank[3].id];
  bindings.GOAL_LISTEN_AUDIO_MANIFEST = JSON.stringify(manifest);
  assert.equal(await resolveGoalListenAssets(unreadable, bindings, target), null);
});

test('rejects a missing or inconsistent D1 row before R2', async t => {
  for (const [field, value] of [
    ['r2_key', 'qa/de-listen/other.wav'], ['lang', 'zh-CN'], ['rate', 0.7],
    ['voices', JSON.stringify([voices.m, voices.f])], ['voices', 'invalid'],
    ['bytes', MAX_PCM_WAV_BYTES + 2], ['duration_ms', 0], ['hash', 'a'.repeat(64)],
  ]) {
    await t.test(field + ' ' + value, async t => {
      const { db, assets, select, calls } = await fixture(t);
      db.sqlite.prepare('UPDATE audio_assets SET ' + field + '=? WHERE hash=?').run(value, assets['de-bakery-v1'].f.hash);
      assert.equal(await select('de-DE'), null);
      assert.deepEqual(calls, []);
    });
  }
});

test('rejects same-size changed bytes, swapped f/m bodies, bad WAV, and duration mismatch', async t => {
  for (const change of ['same-size', 'swapped', 'bad-header', 'duration']) {
    await t.test(change, async t => {
      const { db, assets, bindings, manifest, select } = await fixture(t);
      const { f, m } = assets['de-bakery-v1'];
      const entry = manifest.entries['de-bakery-v1'];
      if (change === 'same-size') f.bytes[44] ^= 0xff;
      if (change === 'swapped') {
        [f.bytes, m.bytes] = [m.bytes, f.bytes];
        const update = db.sqlite.prepare('UPDATE audio_assets SET bytes=?, duration_ms=? WHERE hash=?');
        for (const [object, duration] of [[f, m.duration], [m, f.duration]]) {
          object.metadata.size = object.bytes.length;
          update.run(object.bytes.length, duration, object.hash);
        }
      }
      if (change === 'bad-header') {
        f.bytes[0] = 0;
        entry.f = sha(f.bytes);
      }
      if (change === 'duration') db.sqlite.prepare('UPDATE audio_assets SET duration_ms=201 WHERE hash=?').run(f.hash);
      bindings.GOAL_LISTEN_AUDIO_MANIFEST = JSON.stringify(manifest);
      assert.equal(await select('de-DE'), null);
    });
  }
});

test('rejects a missing or changed second object on a fresh resolve', async t => {
  for (const failure of ['missing', 'etag', 'version', 'mime', 'short-body', 'long-body']) {
    await t.test(failure, async t => {
      const { db, assets, bindings, objects, select } = await fixture(t);
      const proof = await select('de-DE');
      const object = assets['de-bakery-v1'].m;
      const key = object.metadata.key;
      const bucket = bindings.UPLOADS;
      const get = bucket.get.bind(bucket);
      bucket.get = (requested, options) => {
        if (requested === key) {
          if (failure === 'missing') objects.delete(key);
          if (failure === 'etag') object.metadata = { ...object.metadata, etag: 'rewritten' };
          if (failure === 'version') object.metadata = { ...object.metadata, version: 'v2' };
          if (failure === 'mime') object.metadata = { ...object.metadata, httpMetadata: { contentType: 'audio/mp4' } };
          if (failure === 'short-body') object.bytes = object.bytes.subarray(0, object.bytes.length - 2);
          if (failure === 'long-body') object.bytes = new Uint8Array(object.bytes.length + 2);
        }
        return get(requested, options);
      };
      assert.equal(await resolveGoalListenAssets(db, bindings, { locale: 'de-DE', pin: proof.pin, audio: proof.entry.audio }), null);
    });
  }
});

test('preserves transient D1, R2 and body read errors for the caller', async t => {
  const { bindings, select } = await fixture(t);
  const error = Error('transient read');
  const fail = async () => { throw error; };
  await assert.rejects(selectGoalListenAssets({ prepare: () => ({ bind: () => ({ all: fail }) }) }, bindings, 'de-DE'), e => e === error);
  const bucket = bindings.UPLOADS;
  bindings.UPLOADS = { ...bucket, head: fail };
  await assert.rejects(select('de-DE'), e => e === error);
  bindings.UPLOADS = { ...bucket, get: fail };
  await assert.rejects(select('de-DE'), e => e === error);
  bindings.UPLOADS = { ...bucket, async get(...args) {
    const object = await bucket.get(...args);
    return { ...object, body: new ReadableStream({ start(controller) { controller.error(error); } }) };
  } };
  await assert.rejects(select('de-DE'), e => e === error);
});
