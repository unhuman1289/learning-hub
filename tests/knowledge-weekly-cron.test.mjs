import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryDb } from './d1-adapter.mjs';
import { loadWorker, tick } from './fixtures/weekly-worker.mjs';
import * as weekly from '../lib/knowledge/weekly.ts';
import * as weeklySchedule from '../lib/knowledge/weekly-schedule.mjs';

test('the Worker cron runs the weekly maintenance only in the Sunday Berlin slot', async t => {
  const worker = await loadWorker(weekly, weeklySchedule);
  // The job reads the wall clock for freshness; pin it so the test does not age.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-13T03:10:05Z') });
  const db = memoryDb({ through: '0056' });
  t.after(() => db.sqlite.close());
  db.sqlite.exec(`INSERT INTO user(id,name,email,role,status,updated_at) VALUES('demo','Demo','demo@example.test','learner','active',1);
    INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,topic_key,source_scope,created_by,created_at,updated_at)
    VALUES('demo-py','demo','Demo','Demo','skill','active','normal','python','supplemental','demo','t','t')`);
  const runs = () => db.sqlite.prepare('SELECT week,status FROM knowledge_weekly_runs').all().map(row => ({ ...row }));

  await tick(worker, db, '2026-12-13T03:00:00Z'); // Sunday 04:00 Berlin: outside the slot
  await tick(worker, db, '2026-12-12T03:10:00Z'); // Saturday
  assert.deepEqual(runs(), []);
  await tick(worker, db, '2026-12-13T03:10:00Z'); // Sunday 04:10 Berlin
  assert.deepEqual(runs(), [{ week: '2026-12-13', status: 'verified' }]);
  assert.deepEqual(db.sqlite.prepare('SELECT family,edition_id FROM public_reference_editions').all().map(row => ({ ...row })),
    [{ family: 'python-control-flow', edition_id: 'python-control-flow-r1' }]);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM knowledge_sources').get().n, 0, 'a pointer, not a stored copy');
  await tick(worker, db, '2026-12-13T03:20:00Z');
  assert.equal(db.sqlite.prepare('SELECT attempts FROM knowledge_weekly_runs').get().attempts, 1, 'verified week is not re-run');
});
