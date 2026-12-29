import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { memoryDb } from './d1-adapter.mjs';
import { createProfile, setManagePin } from '../lib/profiles.ts';
import { isNightlyStatus, lastDueBackupDay } from '../lib/backup-status.ts';

// Inject the in-memory bindings and request headers. All profile decisions and
// cookies come from the normal handlers, including the explicit management step.
const runtime = globalThis.backupStatusFixture = { env: {}, headers: new Headers() };
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return next('data:text/javascript,export const env=globalThis.backupStatusFixture.env', context);
    if (specifier === 'next/headers') return next('data:text/javascript,export const headers=()=>globalThis.backupStatusFixture.headers', context);
    try { return next(specifier, context); }
    catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier + '.ts', context);
      throw error;
    }
  },
});
const profiles = await import('../app/api/profiles/route.ts');
const status = await import('../app/api/admin/backup-status/route.ts');
const backup = await import('../app/api/admin/backup/route.ts');
hooks.deregister();

const origin = 'https://learn.invalid';
const prefix = 'learning-hub/local/protected-profile-recovery/incomplete/';
const empty = { lastRecordedDay: null, lastIncompleteDay: null, unresolved: false };

async function setup(t) {
  const db = memoryDb({ through: '9999' });
  t.after(() => db.sqlite.close());
  const { id } = await createProfile(db, { displayName: 'Học thử' });
  const calls = [];
  const bucket = {
    async list({ prefix: path }) {
      calls.push(['list', path]);
      return { objects: [{ key: prefix + 'test-daily-2026-03-29.json' }], truncated: false };
    },
  };
  for (const method of ['get', 'head', 'put', 'delete']) {
    bucket[method] = () => { calls.push([method]); throw Error('Unexpected object access'); };
  }
  Object.assign(runtime.env, { DB: db, BUCKET: bucket, APP_ENV: 'local', ENVIRONMENT: 'local',
    HOUSEHOLD_GATE: 'passphrase', PROFILE_COOKIE_SECRET: crypto.randomUUID() });
  runtime.headers = new Headers();
  const jar = new Map();
  async function act(action, data = {}, expected = 200) {
    const headers = new Headers(runtime.headers);
    headers.set('origin', origin);
    headers.set('content-type', 'application/json');
    const res = await profiles.POST(new Request(origin + '/api/profiles', {
      method: 'POST', headers, body: JSON.stringify({ action, ...data }),
    }));
    assert.equal(res.status, expected);
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(';')[0];
      const name = pair.slice(0, pair.indexOf('='));
      if (pair === name + '=') jar.delete(name);
      else jar.set(name, pair);
    }
    runtime.headers.set('cookie', [...jar.values()].join('; '));
  }
  return { db, id, act, calls };
}

test('management needs an active profile and an explicit, accepted management request', async t => {
  const { db, id, act, calls } = await setup(t);
  const pin = '123456'; // synthetic household only
  await setManagePin(db, pin);
  async function denied(code) {
    for (const res of [await status.GET(), await backup.GET(), await backup.POST(new Request(origin, { method: 'POST', headers: { origin } }))]) {
      assert.equal(res.status, code);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(res.headers.has('content-disposition'), false);
    }
  }
  await denied(401);
  await act('manage', { pin });
  await denied(401);
  await act('select', { id });
  await denied(403);
  await act('manage', {}, 403);
  await act('manage', { pin: '9999' }, 403);
  await denied(403);
  assert.deepEqual(calls, []);
  await act('manage', { pin });
  assert.equal((await status.GET()).status, 200);
  assert.equal(db.sqlite.prepare('SELECT role FROM user WHERE id=?').get(id).role, 'learner');
  await act('select', { id });
  await denied(403);
  await act('manage', { pin });
  await act('unmanage');
  await denied(403);
  await act('leave');
  await denied(401);
  assert.deepEqual(calls, [['list', prefix]]);
});

test('nightly status only lists incomplete markers and reads scheduled dates, even with a query', async t => {
  const { db, id, act, calls } = await setup(t);
  await act('select', { id });
  await act('manage');
  assert.equal(status.POST, undefined);
  const changes = () => db.sqlite.prepare('SELECT total_changes() AS n').get().n;
  db.sqlite.exec("INSERT INTO backup_events VALUES ('daily-2026-03-30','t','system:scheduled'), ('daily-2026-03-31','t','manual')");
  const before = changes();
  const expected = { lastRecordedDay: '2026-03-30', lastIncompleteDay: '2026-03-29', unresolved: false };
  for (const res of [await status.GET(), await status.GET(new Request(origin + '/api/admin/backup-status?download=1')),
    await backup.GET(new Request(origin + '/api/admin/backup?status=nightly'))]) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.has('content-disposition'), false);
    assert.equal(res.headers.has('set-cookie'), false);
    assert.deepEqual(await res.json(), expected);
  }
  for (const query of ['', '&', 'status', 'status=', 'stats=nightly', 'status=nightly&status=other', 'status=nightly&download=1']) {
    const res = await backup.GET(new Request(origin + '/api/admin/backup?' + query));
    assert.equal(res.status, 400);
    assert.equal(res.headers.has('content-disposition'), false);
  }
  assert.deepEqual(calls, Array(3).fill(['list', prefix]));
  assert.equal(changes(), before);
});

test('unavailable storage and malformed days never disclose diagnostic details or imply success', async t => {
  const { id, act } = await setup(t);
  await act('select', { id });
  await act('manage');
  for (const bucket of [undefined, { list() { throw Error('fixture-private'); } },
    { list: () => ({ objects: [{ key: prefix + 'fixture-private-daily-2026-02-31.json' }] }) }]) {
    runtime.env.BUCKET = bucket;
    const res = await status.GET();
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /fixture-private|\.json|2026-/);
  }
  runtime.env.DB = { prepare() { throw Error('fixture-private'); } };
  const failed = await status.GET();
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('cache-control'), 'private, no-store');
  assert.doesNotMatch(await failed.text(), /fixture-private/);
  assert.ok(isNightlyStatus(empty));
  assert.ok(isNightlyStatus({ ...empty, lastIncompleteDay: '2026-12-01', unresolved: true }));
  assert.ok(!isNightlyStatus({ ...empty, lastIncompleteDay: '2026-12-01' }));
  assert.ok(!isNightlyStatus({ ...empty, lastRecordedDay: '2026-02-29' }));
  assert.ok(!isNightlyStatus({ ...empty, extra: true }));
});

test('last due day advances at Berlin 03:00 across both DST changes and New Year', () => {
  for (const [iso, previous] of [['2026-01-01T02:00:00Z', '2025-12-31'], ['2026-03-29T01:00:00Z', '2026-03-28'],
    ['2026-08-03T01:00:00Z', '2026-08-02'], ['2026-10-25T02:00:00Z', '2026-10-24']]) {
    assert.equal(lastDueBackupDay(new Date(Date.parse(iso) - 1)), previous);
    assert.equal(lastDueBackupDay(new Date(iso)), iso.slice(0, 10));
  }
});
