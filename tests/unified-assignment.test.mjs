import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { readDailyNotebookPlan } from '../lib/ai-jobs/request-daily-plan.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';
import { createBackup } from '../lib/backup-store.ts';
import { day, job, learner, lesson, now, otherLearner, outcomes, seedHistorical, subject } from './fixtures/unified-assignment.mjs';

for (const through of ['0049', '0050']) {
  test(`frozen ${through} daily API and stored draft survive local export and restore`, async t => {
    const source = memoryDb({through});
    const restored = memoryDb();
    t.after(() => { source.sqlite.close(); restored.sqlite.close(); });
    seedHistorical(source);
    const snapshot = await createBackup(source, learner, now);
    restored.sqlite.exec(buildRestoreSql(snapshot));
    assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(), []);
    for (const db of [source, restored]) {
      assert.deepEqual(await readDailyNotebookPlan(db, learner, subject, day), {id:job, status:'succeeded', learningDay:day, lessonIds:[lesson]});
      assert.equal(await readDailyNotebookPlan(db, otherLearner, subject, day), null);
      assert.equal(db.sqlite.prepare('SELECT outcome FROM ai_jobs WHERE id=?').get(job).outcome, outcomes);
      assert.deepEqual({...db.sqlite.prepare('SELECT draft,draft_revision,origin_job_id FROM learning_lessons WHERE id=?').get(lesson)},
        {draft:'{"i1":{"answer":"Nháp thử"}}', draft_revision:2, origin_job_id:job});
    }
  });
}

test('0051 fences the same Berlin day and disallows old lease, call and apply writers', t => {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  const newDay = '2026-03-30';
  const insert = db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,
    status,dedupe_key,created_at,updated_at,expires_at,assignment_protocol)
    VALUES(?,'plan','daily','scheduled',?,?,?,40,'queued',?,'t','t','2099',?)`);
  assert.equal(insert.run('new',learner,subject,day,'goal:prior',1).changes,0);
  assert.equal(insert.run('new',learner,subject,newDay,'goal:new',1).changes,1);
  assert.equal(insert.run('old',learner,subject,newDay,'old:manual',0).changes,0);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET status='leased',runner='{}' WHERE id='new'").run().changes,0);
  assert.equal(db.sqlite.prepare(`UPDATE ai_jobs SET status='leased',runner='{"goalAssignmentProtocol":1}',
    context_snapshot='{"goalAssignment":{"protocol":1}}' WHERE id='new'`).run().changes,1);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET openai_calls=openai_calls+1 WHERE id='new'").run().changes,0);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET openai_calls=openai_calls+1,assignment_call_serial=openai_calls+1 WHERE id='new'").run().changes,1);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET apply_token='old' WHERE id='new'").run().changes,0);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET apply_token='goal-v1:new' WHERE id='new'").run().changes,1);
  const prepare = db.sqlite.prepare("INSERT INTO prepared_daily_plans(job_id,result,result_hash,created_at) VALUES('new',?,'hash','t')");
  assert.equal(prepare.run('{}').changes,0);
  assert.equal(prepare.run('{"goalAssignment":{"protocol":1}}').changes,1);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET status='failed' WHERE id='new'").run().changes,0);
  assert.equal(db.sqlite.prepare("DELETE FROM prepared_daily_plans WHERE job_id='new'").run().changes,0);
});
