import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {contextExcerpt, notebookKnowledgeCoverage} from '../lib/knowledge/service.ts';
import {setBundleGrant, setBundleUsePaused} from '../lib/knowledge/public-bundle-owner.ts';
import {createBackup} from '../lib/backup-store.ts';
import {buildRestoreSql} from '../lib/backup-contract.mjs';
import {memoryDb} from './d1-adapter.mjs';

const query = 'Python for range break';
const people = [['member-a'], ['member-b'], ['legacy']];

function install(t, {users = true} = {}) {
  const db = memoryDb({through: '0056'});
  t.after(() => db.sqlite.close());
  if (users) for (const [id] of people) {
    db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner','active',1)").run(id, id + '@example.test');
  }
  return db;
}
function books(db) {
  for (const [id] of people) db.sqlite.prepare(`INSERT INTO learner_settings(user_id,updated,role) VALUES(?,'t','adult')`).run(id);
  for (const [id] of people) db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,topic_key,source_scope,created_by,created_at,updated_at)
    VALUES(?,?,'Python','skill','active','python','supplemental',?,'t','t')`).run('book-' + id, id, id);
}
const sources = db => Promise.all(people.map(async ([id]) => Boolean((await contextExcerpt(db, {subjectId: 'book-' + id, learnerId: id, query}))?.notes.length)));
const rows = db => ({
  grants: db.sqlite.prepare('SELECT learner_id,approved,acted_by,acted_at FROM reviewed_public_source_grants ORDER BY learner_id').all().map(row => ({...row})),
  control: db.sqlite.prepare('SELECT id,paused,acted_by FROM reviewed_public_source_control').all().map(row => ({...row})),
});

async function stoppedInstall(t) {
  const db = install(t);
  books(db);
  assert.deepEqual(await sources(db), [true, true, true], 'references are on by default');
  await setBundleGrant(db, 'owner', 'member-a', false);
  db.sqlite.exec("INSERT INTO reviewed_public_source_grants VALUES('legacy',1,'owner','t-legacy')");
  await setBundleUsePaused(db, 'owner', true);
  await setBundleUsePaused(db, 'owner', false);
  assert.deepEqual(await sources(db), [false, true, true]);
  return db;
}
function restoreInto(t, snapshot, options, {users = true} = {}) {
  const target = install(t, {users});
  target.sqlite.exec(buildRestoreSql(snapshot, options));
  return target;
}

test('a same-install restore keeps the explicit profile stop, the pause and a legacy approval exactly', async t => {
  const source = await stoppedInstall(t);
  const snapshot = await createBackup(source, 'admin', new Date('2026-12-10T08:00:00Z'), 'learning-hub-staging');
  assert.deepEqual(snapshot.tables.reviewed_public_source_grants.map(row => [row.learner_id, row.approved]), [['member-a', 0], ['legacy', 1]]);
  const same = restoreInto(t, snapshot, {targetDeploymentId: 'learning-hub-staging'});
  assert.deepEqual(rows(same), rows(source));
  assert.deepEqual(await sources(same), [false, true, true], 'the stopped profile stays off after restore');
  assert.equal(await notebookKnowledgeCoverage(same, 'member-a', 'book-member-a'), 'public-sources-off');

  await setBundleUsePaused(source, 'owner', true);
  const pausedSnapshot = await createBackup(source, 'admin', new Date('2026-12-10T09:00:00Z'), 'learning-hub-staging');
  const paused = restoreInto(t, pausedSnapshot, {targetDeploymentId: 'learning-hub-staging'});
  assert.deepEqual(rows(paused).control, [{id: 1, paused: 1, acted_by: 'owner'}]);
  assert.deepEqual(await sources(paused), [false, false, false], 'a global pause survives restore');
});

test('another install, missing profiles, older snapshots and re-imports fail closed', async t => {
  const source = await stoppedInstall(t);
  const snapshot = await createBackup(source, 'admin', new Date('2026-12-10T08:00:00Z'), 'learning-hub-staging');

  for (const options of [{}, {targetDeploymentId: 'learning-hub-production'}, {targetDeploymentId: ''}]) {
    const other = restoreInto(t, snapshot, options);
    assert.deepEqual(rows(other).grants.map(row => [row.learner_id, row.approved]), [['member-a', 0]], 'stops move, approvals do not');
    assert.deepEqual(await sources(other), [false, true, true]);
  }

  const noProfiles = restoreInto(t, snapshot, {targetDeploymentId: 'learning-hub-staging'}, {users: false});
  assert.deepEqual(rows(noProfiles), {grants: [], control: [{id: 1, paused: 1, acted_by: 'system:restore'}]}, 'an unplaceable stop pauses everything');

  const older = structuredClone(snapshot);
  delete older.tables.reviewed_public_source_grants;
  delete older.tables.reviewed_public_source_control;
  const fromOlder = restoreInto(t, older, {targetDeploymentId: 'learning-hub-staging'});
  assert.deepEqual(rows(fromOlder), {grants: [], control: [{id: 1, paused: 1, acted_by: 'system:restore'}]}, 'a snapshot without stops cannot prove none existed');
  assert.deepEqual(await sources(fromOlder), [false, false, false]);

  // An importer replays the SQL with INSERT OR IGNORE over a target that is more permissive: it only tightens.
  const reimport = install(t);
  books(reimport);
  reimport.sqlite.exec("INSERT INTO reviewed_public_source_grants VALUES('member-a',1,'target','t');INSERT INTO reviewed_public_source_control VALUES(1,0,'target','t')");
  const paused = structuredClone(snapshot);
  paused.tables.reviewed_public_source_control[0].paused = 1;
  reimport.sqlite.exec(buildRestoreSql(paused, {targetDeploymentId: 'learning-hub-staging'}).replaceAll('INSERT INTO ', 'INSERT OR IGNORE INTO '));
  assert.deepEqual(rows(reimport).grants.map(row => [row.learner_id, row.approved]), [['legacy', 1], ['member-a', 0]]);
  assert.equal(rows(reimport).control[0].paused, 1);

  // A restore never resumes a paused target or turns a stop into an approval.
  const strict = install(t);
  books(strict);
  strict.sqlite.exec("INSERT INTO reviewed_public_source_grants VALUES('legacy',0,'target','t');INSERT INTO reviewed_public_source_control VALUES(1,1,'target','t')");
  strict.sqlite.exec(buildRestoreSql(snapshot, {targetDeploymentId: 'learning-hub-staging'}).replaceAll('INSERT INTO ', 'INSERT OR IGNORE INTO '));
  assert.deepEqual(rows(strict).grants.map(row => [row.learner_id, row.approved]), [['legacy', 0], ['member-a', 0]]);
  assert.deepEqual(rows(strict).control, [{id: 1, paused: 1, acted_by: 'target'}]);

  assert.throws(() => buildRestoreSql({...snapshot, tables: {...snapshot.tables, reviewed_public_source_grants: [{learner_id: 'x', approved: 2, acted_by: 'o', acted_at: 't'}]}}), /Invalid cell/);
  const legacy = {format: 3, tables: Object.fromEntries(Object.entries(snapshot.tables).filter(([table]) => !table.startsWith('reviewed_public_source_')))};
  assert.doesNotMatch(buildRestoreSql(legacy), /reviewed_public_source/, 'format 1–3 exports predate the reference lane');
});

test('workerd D1 runs the restore statements and the private drill verifies the stop', async t => {
  const source = await stoppedInstall(t);
  const snapshot = await createBackup(source, 'admin', new Date('2026-12-10T08:00:00Z'), 'learning-hub-staging');
  const {Miniflare} = await import('miniflare');
  const mf = new Miniflare({modules: true, script: 'export default {fetch:()=>new Response()}',
    d1Databases: {DB: 'synthetic-restore'}, compatibilityDate: '2026-05-15', compatibilityFlags: ['nodejs_compat']});
  t.after(() => mf.dispose());
  const d1 = await mf.getD1Database('DB');
  const schema = install(t, {users: false}).sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await d1.batch(schema.map(row => d1.prepare(row.sql)));
  await d1.batch(people.map(([id]) => d1.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner','active',1)").bind(id, id + '@example.test')));
  const statements = buildRestoreSql(snapshot, {targetDeploymentId: 'learning-hub-staging'}).split('\n').filter(Boolean);
  await d1.batch(statements.map(sql => d1.prepare(sql)));
  const {results} = await d1.prepare('SELECT learner_id,approved FROM reviewed_public_source_grants ORDER BY learner_id').all();
  assert.deepEqual(results, [{learner_id: 'legacy', approved: 1}, {learner_id: 'member-a', approved: 0}]);
  assert.equal((await d1.prepare('SELECT paused FROM reviewed_public_source_control').first()).paused, 0);

  const directory = mkdtempSync(join(tmpdir(), 'reviewed-restore-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const drill = file => spawnSync(process.execPath, ['scripts/restore-drill.mjs', '--file', file], {encoding: 'utf8'});
  writeFileSync(join(directory, 'current.json'), JSON.stringify(snapshot));
  const current = drill(join(directory, 'current.json'));
  assert.equal(current.status, 0, current.stderr);
  const report = JSON.parse(current.stdout).tables;
  assert.deepEqual(report.filter(row => row.table.startsWith('reviewed_public_source_')),
    [{table: 'reviewed_public_source_grants', rows: 0, stops: 1}, {table: 'reviewed_public_source_control', paused: true}],
    'the drill has no profiles, so the stop pauses everything');
});
