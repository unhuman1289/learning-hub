import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {Miniflare} from 'miniflare';
import {berlinDay} from '../lib/daily-policy.ts';
import {
  addSecondsSql, readDaySql, readTargetSql, setTargetSql, toStudyDay,
  insertStudyBatchSql, addStudyBatchSecondsSql, validStudyBatchId, validReportSeconds, validTargetMinutes, isStudyTrack, DEFAULT_TARGET_MINUTES,
} from '../lib/study-sql.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../drizzle/0006_study_time.sql', import.meta.url), 'utf8').replaceAll('--> statement-breakpoint', ''));
  return db;
}

test('study seconds add up per account, Berlin day and notebook', () => {
  const db = database();
  const add = (user, day, track, seconds) => db.prepare(addSecondsSql).run(user, day, track, seconds, `${day}T10:00:00.000Z`);
  add('vu', '2026-10-09', 'AI', 30);
  add('vu', '2026-10-09', 'AI', 45);
  add('vu', '2026-10-09', 'Deutsch', 60);
  add('vu', '2026-10-08', 'AI', 120);
  add('ly', '2026-10-09', 'AI', 90);
  const day = toStudyDay('2026-10-09', db.prepare(readDaySql).all('vu', '2026-10-09'), db.prepare(readTargetSql).get('vu')?.target);
  assert.deepEqual(day, {day: '2026-10-09', targetMinutes: DEFAULT_TARGET_MINUTES, seconds: {AI: 75, Deutsch: 60}});
  assert.deepEqual(db.prepare(readDaySql).all('ly', '2026-10-09').map(row => ({...row})), [{track: 'AI', seconds: 90}]);
});

test('a day never holds more than 24 hours for one notebook', () => {
  const db = database();
  db.prepare('INSERT INTO study_time (user_id, day, track, seconds, updated) VALUES (?,?,?,?,?)').run('vu', '2026-10-09', 'AI', 86_390, 'x');
  db.prepare(addSecondsSql).run('vu', '2026-10-09', 'AI', 120, 'y');
  assert.equal(db.prepare(readDaySql).get('vu', '2026-10-09').seconds, 86_400);
});

test('daily target defaults to 45 minutes and is stored per account', () => {
  const db = database();
  assert.equal(toStudyDay('2026-10-09', [], db.prepare(readTargetSql).get('vu')?.target).targetMinutes, 45);
  db.prepare(setTargetSql).run('vu', 90, 'a');
  db.prepare(setTargetSql).run('vu', 45, 'b');
  assert.equal(db.prepare(readTargetSql).get('vu').target, 45);
  assert.equal(db.prepare(readTargetSql).get('ly'), undefined);
});

test('reports and targets are validated before they reach the database', () => {
  assert.equal(validReportSeconds(30), true);
  assert.equal(validReportSeconds(0), false);
  assert.equal(validReportSeconds(121), false);
  assert.equal(validReportSeconds(2.5), false);
  assert.equal(validTargetMinutes(60), true);
  assert.equal(validTargetMinutes(4), false);
  assert.equal(validTargetMinutes(721), false);
  assert.equal(isStudyTrack('Bột'), true);
  assert.equal(isStudyTrack('Chemistry'), false);
});

test('D1 records a batch once across concurrent retries and the Berlin DST day boundary', async t => {
  const mf = new Miniflare({
    modules: true, script: 'export default { fetch: () => new Response() }',
    d1Databases: ['DB'], compatibilityDate: '2026-05-15',
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const sql = file => readFileSync(new URL('../drizzle/' + file, import.meta.url), 'utf8');
  for (const statement of sql('0006_study_time.sql').split('--> statement-breakpoint')) {
    if (statement.trim()) await db.prepare(statement).run();
  }
  const old = '2026-10-24T21:59:59.000Z';
  const after = '2026-10-24T22:00:00.000Z';
  const dst = '2026-10-25T01:00:00.000Z';
  assert.equal(berlinDay(new Date(old)), '2026-10-24');
  assert.equal(berlinDay(new Date(after)), '2026-10-25');
  assert.equal(berlinDay(new Date(dst)), '2026-10-25');
  await db.prepare(addSecondsSql).bind('demo', '2026-10-24', 'AI', 10, old).run();
  await db.prepare(sql('0066_study_batches.sql')).run();

  const first = crypto.randomUUID(), next = crypto.randomUUID(), failed = crypto.randomUUID();
  const write = (batchId, date, track = 'AI') => db.batch([
    db.prepare(insertStudyBatchSql).bind('demo', batchId),
    db.prepare(addStudyBatchSecondsSql).bind('demo', berlinDay(new Date(date)), track, 30, date),
  ]);
  assert.equal(validStudyBatchId(first), true);
  assert.equal(validStudyBatchId('different-id'), false);
  await Promise.all([write(first, old), write(first, old)]);
  await Promise.all([write(first, after), write(next, after), write(next, dst)]);
  await assert.rejects(write(failed, dst, null));
  await write(failed, dst);
  assert.equal((await db.prepare(readDaySql).bind('demo', '2026-10-24').first()).seconds, 40);
  assert.equal((await db.prepare(readDaySql).bind('demo', '2026-10-25').first()).seconds, 60);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM study_batches').first('n'), 3);
});

test('backup and restore preserve study receipts alongside totals, including pre-migration snapshots', async t => {
  const { memoryDb } = await import('./d1-adapter.mjs');
  const { createBackup } = await import('../lib/backup-store.ts');
  const { buildRestoreSql } = await import('../lib/backup-contract.mjs');
  for (const through of ['0065', '0066']) {
    const source = memoryDb({ through });
    const target = memoryDb({ through: '0066' });
    t.after(() => { source.sqlite.close(); target.sqlite.close(); });
    const batchId = crypto.randomUUID();
    source.sqlite.prepare(addSecondsSql).run('demo', '2026-12-12', 'AI', 30, 't');
    if (through === '0066') source.sqlite.prepare(insertStudyBatchSql).run('demo', batchId);
    const snapshot = await createBackup(source, 'demo');
    target.sqlite.exec(buildRestoreSql(snapshot));
    assert.equal(target.sqlite.prepare(readDaySql).get('demo', '2026-12-12').seconds, 30);
    assert.deepEqual(target.sqlite.prepare('SELECT batch_id FROM study_batches').all().map(row => row.batch_id),
      through === '0066' ? [batchId] : []);
  }
});

test('0066 upgrades the 0065 Speaking schema and preserves existing verification, consent and totals', async t => {
  const { memoryDb } = await import('./d1-adapter.mjs');
  const db = memoryDb({ through: '0065' });
  t.after(() => db.sqlite.close());
  const learner = 'demo-profile', account = 'demo-mailbox', day = '2026-12-12';
  db.sqlite.prepare(addSecondsSql).run(learner, day, 'AI', 30, 't');
  db.sqlite.prepare('INSERT INTO speaking_profile_verifications VALUES (?, ?, 2, 100)').run(learner, account);
  db.sqlite.prepare(
    "INSERT INTO speaking_profile_consents VALUES (?, 1, ?, 2, 'demo-project', 'demo-notice', 'grant', 105, 0)",
  ).run(learner, account);
  const verification = () => db.sqlite.prepare('SELECT * FROM speaking_profile_verifications').get();
  const consent = () => db.sqlite.prepare('SELECT * FROM speaking_profile_consents').get();
  const before = [verification(), consent()];
  assert.equal(db.sqlite.prepare("SELECT name FROM sqlite_schema WHERE name = 'study_batches'").get(), undefined);

  db.sqlite.exec(readFileSync(new URL('../drizzle/0066_study_batches.sql', import.meta.url), 'utf8'));
  const batchId = crypto.randomUUID();
  const write = () => db.batch([
    db.prepare(insertStudyBatchSql).bind(learner, batchId),
    db.prepare(addStudyBatchSecondsSql).bind(learner, day, 'AI', 30, 'later'),
  ]);
  await write();
  await write();
  assert.equal(db.sqlite.prepare(readDaySql).get(learner, day).seconds, 60);
  assert.deepEqual([verification(), consent()], before);
});
