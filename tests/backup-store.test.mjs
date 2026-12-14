import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { createStoredBackup, getLatestStoredBackup, readBackupStatus } from '../lib/backup-store.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';

function memoryBucket() {
  const objects = new Map();
  return {
    objects,
    async put(key, value, options) {
      objects.set(key, { value: String(value), options, uploaded: new Date() });
    },
    async get(key) {
      const entry = objects.get(key);
      return entry ? { body: new Response(entry.value).body, httpMetadata: entry.options?.httpMetadata } : null;
    },
    async list({ prefix, cursor, limit = 1000 }) {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = cursor ? keys.indexOf(cursor) + 1 : 0;
      const page = keys.slice(start, start + limit);
      return { objects: page.map((key) => ({ key })), truncated: start + limit < keys.length, cursor: page.at(-1) };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  };
}

test('daily cron journal survives backup and older schemas remain readable',async t=>{
  for (const through of ['0042','0043']) {
    const db=memoryDb({through}); t.after(()=>db.sqlite.close());
    if(through==='0043') db.sqlite.prepare("INSERT INTO daily_cron_runs VALUES('2026-10-13','t','t','verified','[]','{}','done')").run();
    const bucket=memoryBucket();
    const stored=await createStoredBackup(db,bucket,{environment:'local',createdBy:'fixture',now:new Date('2026-10-13T00:00:00Z'),backupId:'fixture'});
    const snapshot=JSON.parse(bucket.objects.get(stored.key).value);
    const restored=memoryDb(); t.after(()=>restored.sqlite.close());
    restored.sqlite.exec(buildRestoreSql(snapshot));
    const rows=restored.sqlite.prepare('SELECT * FROM daily_cron_runs').all();
    assert.equal(rows.length,through==='0043'?1:0);
    if(rows.length) assert.deepEqual({...rows[0]},{learning_day:'2026-10-13',scheduled_at:'t',captured_at:'t',status:'verified',snapshot:'[]',outcome:'{}',finished_at:'done'});
    if(through==='0042') {
      delete snapshot.tables.daily_cron_runs;
      const oldFormat=memoryDb();t.after(()=>oldFormat.sqlite.close());
      oldFormat.sqlite.exec(buildRestoreSql(snapshot));
      assert.equal(oldFormat.sqlite.prepare('SELECT count(*) n FROM daily_cron_runs').get().n,0);
    }
  }
});

test('R2 backup stores one D1 snapshot and records completion only after object write', async () => {
  const db = memoryDb();
  const bucket = memoryBucket();
  const now = new Date('2026-10-09T01:00:00.000Z');
  const stored = await createStoredBackup(db, bucket, {
    environment: 'staging', createdBy: 'admin-1', now, backupId: 'daily-2026-10-09',
  });

  assert.equal(stored.retentionWarning, false);
  const object = bucket.objects.get(stored.key);
  const backup = JSON.parse(object.value);
  assert.equal(backup.deploymentId, 'learning-hub');
  assert.equal(backup.backupId, 'daily-2026-10-09');
  assert.equal(backup.tables.learning_lessons.length, 0);
  assert.match(stored.key, /^learning-hub\/staging\/backups\//);
  assert.equal(db.sqlite.prepare('SELECT created_by FROM backup_events WHERE id=?').get(stored.backupId).created_by, 'admin-1');
  assert.equal(object.options.httpMetadata.contentType, 'application/json; charset=utf-8');
  db.sqlite.close();
});

test('failed R2 put does not mark a backup successful in D1', async () => {
  const db = memoryDb();
  const bucket = memoryBucket();
  bucket.put = async () => { throw new Error('simulated R2 failure'); };
  await assert.rejects(createStoredBackup(db, bucket, { environment: 'staging', createdBy: 'admin-1' }));
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM backup_events').get().n, 0);
  db.sqlite.close();
});

test('import marker is not reported as a backup and admin can retrieve the newest R2 object', async () => {
  const db = memoryDb();
  const bucket = memoryBucket();
  db.sqlite.prepare('INSERT INTO backup_events(id,created_at,created_by) VALUES(?,?,?)')
    .run('sites-import-test', '2026-10-09T01:00:00.000Z', 'system:sites-import:test');
  assert.equal((await readBackupStatus(db, new Date('2026-10-09T02:00:00.000Z'))).due, true);

  const stored = await createStoredBackup(db, bucket, { environment: 'staging', createdBy: 'admin-1', now: new Date('2026-10-09T02:00:00.000Z') });
  const status = await readBackupStatus(db, new Date('2026-10-09T02:05:00.000Z'));
  assert.equal(status.due, false);
  const latest = await getLatestStoredBackup(bucket, 'staging');
  assert.equal(latest.key, stored.key);
  assert.ok(latest.object.body);
  db.sqlite.close();
});

test('R2 retention keeps the newest 30 app backups and leaves unrelated objects alone', async () => {
  const db = memoryDb();
  const bucket = memoryBucket();
  const prefix = 'learning-hub/staging/backups/';
  for (let day = 1; day <= 32; day += 1) {
    const date = new Date(Date.UTC(2026, 0, day)).toISOString().replaceAll(':', '-');
    bucket.objects.set(`${prefix}${date}-backup-${day}.json`, { value: '{}' });
  }
  bucket.objects.set('someone-elses-object.json', { value: '{}' });

  const result = await createStoredBackup(db, bucket, {
    environment: 'staging', createdBy: 'admin-1', now: new Date('2026-02-03T00:00:00.000Z'), backupId: 'newest',
  });
  const appBackups = [...bucket.objects.keys()].filter((key) => key.startsWith(prefix));
  assert.equal(appBackups.length, 30);
  assert.equal(bucket.objects.has('someone-elses-object.json'), true);
  assert.equal(bucket.objects.has(`${prefix}2026-01-01T00-00-00.000Z-backup-1.json`), false);
  assert.equal(result.retentionWarning, false);
  db.sqlite.close();
});

test('notebook source policies round-trip exactly and pre-scope exports restore restricted', async t => {
  const db = memoryDb({through:'0088'});
  const restored = memoryDb({through:'0088'});
  const legacy = memoryDb({through:'0088'});
  for (const fixture of [db, restored, legacy]) t.after(() => fixture.sqlite.close());

  const insert = db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,created_by,created_at,updated_at,source_scope,source_scope_review_pending)
    VALUES(?,'demo','Notebook ' || ?,'skill','demo','t','t',?,?)`);
  for (const [id, scope, pending] of [
    ['nb', 'notebook', 0], ['supplemental', 'supplemental', 0],
    ['pending', null, 1], ['unset', null, 0],
  ]) insert.run(id, id, scope, pending);

  db.sqlite.exec(`INSERT INTO knowledge_versions(seq,id,status,created_by,reason,created_at)
    VALUES(1,'fixture-version','active','demo','Synthetic round trip','t');
    INSERT INTO knowledge_sources(id,url,title,publisher,source_type,read_scope,retrieved_at,language,added_seq,created_by)
    VALUES('fixture-src','https://fixture.example.test/book','Reference','Demo','official_doc','full','2026-03-20T08:00:00Z','vi',1,'demo');
    INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq)
    VALUES('fixture-note','fixture-src','Title','Synthetic source excerpt',1);
    INSERT INTO knowledge_links(note_id,subject_id,added_seq) VALUES('fixture-note','nb',1);`);

  const bucket = memoryBucket();
  const stored = await createStoredBackup(db, bucket, {environment:'local', createdBy:'demo'});
  const snapshot = JSON.parse(bucket.objects.get(stored.key).value);
  restored.sqlite.exec(buildRestoreSql(snapshot));
  const select = fixture => fixture.sqlite.prepare(
    'SELECT id,source_scope,source_scope_review_pending FROM subjects ORDER BY id',
  ).all().map(row => Object.values(row));
  assert.deepEqual(select(restored), [
    ['nb', 'notebook', 0], ['pending', null, 1], ['supplemental', 'supplemental', 0], ['unset', null, 0],
  ]);

  const linked = restored.sqlite.prepare(`SELECT src.id,src.url,n.body,s.source_scope
    FROM subjects s JOIN knowledge_links l ON l.subject_id=s.id
    JOIN knowledge_notes n ON n.id=l.note_id JOIN knowledge_sources src ON src.id=n.source_id`).get();
  assert.deepEqual({...linked}, {
    id:'fixture-src', url:'https://fixture.example.test/book', body:'Synthetic source excerpt', source_scope:'notebook',
  });

  for (const row of snapshot.tables.subjects) {
    delete row.source_scope;
    delete row.source_scope_review_pending;
  }
  legacy.sqlite.exec(buildRestoreSql(snapshot));
  assert.deepEqual(select(legacy), [
    ['nb', 'notebook', 1], ['pending', 'notebook', 1], ['supplemental', 'notebook', 1], ['unset', 'notebook', 1],
  ]);
});
