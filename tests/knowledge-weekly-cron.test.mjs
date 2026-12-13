import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { memoryDb } from './d1-adapter.mjs';
import { loadWorker, tick } from './fixtures/weekly-worker.mjs';
import * as weekly from '../lib/knowledge/weekly.ts';
import * as weeklySchedule from '../lib/knowledge/weekly-schedule.mjs';
import * as skillSchedule from '../lib/learner-model/skill-schedule.mjs';

const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
const productionCron = config.env.production.triggers.crons.find(cron => cron === skillSchedule.assessmentMaintenanceCron);
assert.ok(productionCron, 'production must use the exported skill maintenance cron');
const productionEnv = { ENVIRONMENT: config.env.production.vars.ENVIRONMENT };
const stagingEnv = { ENVIRONMENT: config.env.staging.vars.ENVIRONMENT };
assert.ok(config.env.staging.triggers.crons.includes(productionCron));

async function setup(t) {
  const events = [];
  const capture = event => events.push(structuredClone(event));
  // The handler checks delivery time and the job checks source freshness.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-20T03:10:05Z') });
  const worker = await loadWorker(weekly, weeklySchedule, {
    '../lib/learner-model/skill-schedule.mjs': skillSchedule,
  }, { info: capture, error: capture });
  const outbound = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
  t.after(() => assert.equal(outbound.mock.callCount(), 0));
  const db = memoryDb({ through: '0056' });
  t.after(() => db.sqlite.close());
  const run = (stamp, binding = db, cron = productionCron, env = productionEnv) => tick(worker, binding, stamp, cron, env);
  return { db, run, events };
}

const statusEvent = (status, scheduledAt) => ({ event: 'knowledge_weekly', status, scheduledAt });

test('the Worker cron runs the weekly maintenance only in the Sunday Berlin slot', async t => {
  const { db, run, events } = await setup(t);
  db.sqlite.exec(`INSERT INTO user(id,name,email,role,status,updated_at) VALUES('demo','Demo','demo@example.test','learner','active',1);
    INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,topic_key,source_scope,created_by,created_at,updated_at)
    VALUES('demo-py','demo','Demo','Demo','skill','active','normal','python','supplemental','demo','t','t')`);
  const runs = () => db.sqlite.prepare('SELECT week,status FROM knowledge_weekly_runs ORDER BY week').all().map(row => ({ ...row }));

  await run('2026-12-13T03:00:00Z');
  await run('2026-12-13T03:09:59.999Z');
  await run('2026-12-13T03:11:00Z');
  await run('2026-12-13T04:51:00Z');
  await run('2026-12-14T03:10:10Z');
  await run('invalid');
  await run('2026-12-13T03:10:00Z', db, '10 * * * *');
  assert.deepEqual(runs(), []);
  assert.deepEqual(events, []);
  await run('2026-12-13T03:10:00.001Z');
  assert.deepEqual(runs(), [{ week: '2026-12-13', status: 'verified' }]);
  assert.deepEqual(db.sqlite.prepare('SELECT family,edition_id FROM public_reference_editions').all().map(row => ({ ...row })),
    [{ family: 'python-control-flow', edition_id: 'python-control-flow-r1' }]);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM knowledge_sources').get().n, 0, 'a pointer, not a stored copy');
  await run('2026-12-13T03:20:10Z');
  await run('2026-12-13T15:40:00Z');
  assert.equal(db.sqlite.prepare('SELECT attempts FROM knowledge_weekly_runs').get().attempts, 1, 'verified week is not re-run');
  assert.deepEqual(events, [statusEvent('verified', '2026-12-13T03:10:00.001Z')]);

  await run('2026-03-29T02:10:10Z', db, productionCron, stagingEnv); // DST starts, 04:10 Berlin
  await run('2026-10-25T04:50:59.999Z'); // DST ends, final instant of 05:50 Berlin
  assert.deepEqual(runs(), ['2026-03-29', '2026-10-25', '2026-12-13'].map(week => ({ week, status: 'verified' })));
});

test('the Worker accepts catch-up only in production while the delivery window is open', async t => {
  const { db, run, events } = await setup(t);
  const scheduledAt = '2026-12-13T21:50:00.000Z';
  const runs = () => db.sqlite.prepare('SELECT count(*) AS n FROM knowledge_weekly_runs').get().n;
  for (const [actual, env] of [
    ['2026-12-13T21:50:37.125Z', stagingEnv],
    ['2026-12-13T21:50:37.125Z', {}],
    ['2026-12-13T21:49:59.999Z', productionEnv],
    ['2026-12-13T21:51:00.000Z', productionEnv],
    ['2026-12-14T01:00:00.000Z', productionEnv], // Monday 02:00 Berlin
  ]) {
    t.mock.timers.setTime(Date.parse(actual));
    await run(scheduledAt, db, productionCron, env);
    assert.equal(runs(), 0, actual);
    assert.deepEqual(events, []);
  }
  t.mock.timers.setTime(Date.parse('2026-12-13T21:50:59.999Z'));
  await run(scheduledAt);
  assert.equal(runs(), 1);
  assert.deepEqual(events, [statusEvent('verified', scheduledAt)]);
});

test('one-day catch-up retries on the production timer and verifies coverage once', async t => {
  const { db, run, events } = await setup(t);
  const outcome = () => db.sqlite.prepare('SELECT week,scheduled_at,status,attempts,receipt FROM knowledge_weekly_runs').get();
  t.mock.timers.setTime(Date.parse('2026-12-13T16:00:00Z'));
  for (const stamp of [
    '2026-12-06T15:40:00Z', '2026-12-12T15:40:00Z', '2026-12-13T15:39:59.999Z',
    '2026-12-13T15:41:00Z', '2026-12-13T15:42:00Z', '2026-12-13T21:51:00Z',
    '2026-12-14T15:40:00Z', '2026-12-20T15:40:00Z', 'invalid',
  ]) await run(stamp);
  await run('2026-12-13T15:40:00Z', db, '*/5 * * * *');
  assert.equal(outcome(), undefined);
  assert.deepEqual(events, []);

  t.mock.timers.setTime(Date.parse('2026-12-13T15:40:00.001Z'));
  await run('2026-12-13T15:40:00Z', null);
  await run('2026-12-13T15:40:00.001Z', { ...db, prepare(sql) {
    if (sql.includes('INSERT INTO knowledge_weekly_runs')) throw new Error('private data in D1 error');
    return db.prepare(sql);
  } });
  assert.equal(outcome(), undefined);
  const entryEvents = [
    statusEvent('missing_d1', '2026-12-13T15:40:00.000Z'),
    statusEvent('claim_unconfirmed', '2026-12-13T15:40:00.001Z'),
  ];
  assert.deepEqual(events, entryEvents);

  t.mock.timers.setTime(Date.parse('2026-12-13T15:51:35Z'));
  await run('2026-12-13T15:50:10Z', { ...db, prepare(sql) {
    if (sql.includes('SELECT 1 FROM reviewed_public_source_control')) throw new Error('private data after claim');
    return db.prepare(sql);
  } });
  assert.equal(outcome().status, 'failed');
  assert.equal(outcome().attempts, 1);
  db.sqlite.exec(`INSERT INTO user(id,name,email,role,status,updated_at) VALUES
    ('first','Demo','first@example.test','learner','active',1), ('second','Demo','second@example.test','learner','active',1);
    INSERT INTO subjects(id,learner_id,title,template,status,sensitivity,topic_key,source_scope,created_by,created_at,updated_at) VALUES
      ('public','first','Demo','skill','active','normal','python','supplemental','first','t','t'),
      ('strict','second','Demo','skill','active','normal','python','notebook','second','t','t'),
      ('unmatched','second','Other demo','skill','active','normal','custom:unmatched','supplemental','second','t','t');`);
  t.mock.timers.setTime(Date.parse('2026-12-13T21:50:59.999Z'));
  await run('2026-12-13T21:50:59.999Z'); // last possible catch-up minute
  const { week, scheduled_at, status, attempts, receipt } = outcome();
  assert.deepEqual([week, scheduled_at, status, attempts], ['2026-12-13', '2026-12-13T15:50:10.000Z', 'verified', 2]);
  const { scheduledAt, measures, outcomes } = JSON.parse(receipt);
  assert.equal(scheduledAt, '2026-12-13T21:50:59.999Z');
  assert.equal(measures.scannedNotebooks, 3);
  assert.equal(measures.scannedProfiles, 2);
  assert.deepEqual([outcomes.matched, outcomes['strict-own-sources'], outcomes['unresolved-custom-topic']], [1, 1, 1]);
  const stored = outcome();
  await run('2026-12-13T21:50:59.999Z');
  assert.deepEqual(outcome(), stored);
  assert.deepEqual(events, [...entryEvents,
    statusEvent('failed', '2026-12-13T15:50:10.000Z'),
    statusEvent('verified', '2026-12-13T21:50:59.999Z'),
  ]);

  t.mock.timers.setTime(Date.parse('2026-12-20T03:10:41Z'));
  await run('2026-12-20T03:10:41Z');
  assert.equal(db.sqlite.prepare('SELECT status FROM knowledge_weekly_runs WHERE week=?').get('2026-12-20').status, 'verified');
});
