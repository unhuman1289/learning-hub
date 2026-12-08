import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openNotebook } from '../lib/subjects/service.ts';
import { parseSubjectInput } from '../lib/subjects/policy.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { applyResult } from '../lib/ai-jobs/result.ts';
import { processJob } from '../lib/ai/job.mjs';
import { readLessonV2 } from '../lib/lesson-v2/store.ts';
import { memoryDb } from './d1-adapter.mjs';
import { readDailyNotebookPlan } from '../lib/ai-jobs/request-daily-plan.ts';
import { buildRestoreSql } from '../lib/backup-contract.mjs';
import { createBackup } from '../lib/backup-store.ts';
import { day, domainGoal, job, languageGoal, learner, lesson, now, openingResult, otherLearner, outcomes, seedDomainSource, seedHistorical, subject, writer } from './fixtures/unified-assignment.mjs';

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

const client = {id:'fixture',scopes:['jobs:plan'],purposes:['daily','initial','request'],triggers:['scheduled','on_demand','deferred']};
const capabilities = ['lesson-v3','roadmap-v2','adaptive-plan','goal-assignment-v1'];
const runner = {name:'synthetic',version:'1',model:'fixture'};
const leaseInput = {kinds:['plan'],capabilities,max:1,runner};

for (const domain of [false,true]) test(`one initial author and writer for the ${domain?'German-medium domain':'language'} goal`, async t => {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  const owner = domain ? otherLearner : learner;
  const goal = domain ? domainGoal : languageGoal;
  const created = await openNotebook(db,writer,owner,owner,parseSubjectInput({title:'Deutsch',goal,sensitivity:domain?'clinical':'normal'}),now,{classifyOnOpen:true});
  assert.equal(created.goal,goal);
  assert.equal(created.framework.key,'milestones');
  assert.equal(created.setupProtocol,1);
  assert.equal(created.learningPurpose,null);
  if (domain) seedDomainSource(db,created.id);
  const row = db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(created.id);
  assert.ok(row);
  assert.deepEqual(await leaseJobs(db,client,{...leaseInput,capabilities:capabilities.slice(0,-1),jobId:row.id},'test',now),[]);
  const [lease] = await leaseJobs(db,client,{...leaseInput,jobId:row.id},'test',now);
  const context = JSON.parse((await readJob(db,row.id)).context_snapshot);
  assert.equal(context.goalAssignment.protocol,1);
  assert.equal(context.languagePlan,undefined);
  assert.equal(context.subjects[0].opening,undefined);
  assert.equal(context.subjects[0].goal,goal);
  assert.equal(context.goalAssignment.openedSources.length,Number(domain));
  const result = openingResult(context,domain);
  const dry = async body => applyResult(db,client,row.id,lease.leaseToken,body,true,now);
  const bad = structuredClone(result);
  bad.goalAssignment.scenario.steps[0].items.reverse();
  assert.equal((await dry(bad)).status,422);
  const inventedSource = structuredClone(result);
  inventedSource.goalAssignment.scenario.sourceIds = ['invented'];
  assert.equal((await dry(inventedSource)).status,422);
  assert.equal(db.sqlite.prepare('SELECT status FROM subjects WHERE id=?').get(created.id).status,'setup');
  assert.equal((await dry(result)).status,200,JSON.stringify(await dry(result)));
  const readState = async id => {const saved=await readJob(db,id);return {status:saved.status,outcome:saved.outcome&&JSON.parse(saved.outcome),resultHash:saved.result_hash};};
  let calls = 0;
  const processed = await processJob({
    context:async()=>context, heartbeat:async()=>({}), state:readState,
    async result(entry,body,dryRun) {
      const applied=await applyResult(db,client,entry.jobId,entry.leaseToken,body,dryRun,now);
      return {status:applied.status,body:applied};
    },
    fail:async(_lease,reason)=>assert.fail(reason),
  },lease,{name:'openai',queueVision:true,async run({user,system,schema}) {
    calls++;
    assert.match(system,/goalAssignment protocol 1/);
    assert.ok(schema.required.includes('goalAssignment'));
    assert.equal(schema.properties.subjects.items.properties.notebookSetup,undefined);
    assert.ok(user.includes(goal));
    assert.ok(user.includes('listeningLanguages'));
    return {json:result,usage:result.usage};
  }});
  assert.equal(processed.status,'succeeded',JSON.stringify(processed));
  assert.equal(calls,1);
  const {outcome} = await readState(row.id);
  const delivered = outcome.goalAssignment.delivery;
  assert.deepEqual(delivered.itemIds,['i1','i2','i3','i4','i5']);
  assert.equal(outcome.subjects[0].lessonIds[0],delivered.lessonId);
  const assignment = db.sqlite.prepare('SELECT * FROM goal_assignments WHERE job_id=?').get(row.id);
  assert.equal(assignment.metadata_hash,delivered.metadataHash);
  assert.equal(db.sqlite.prepare('SELECT learning_purpose FROM subjects WHERE id=?').get(created.id).learning_purpose,null);
  const saved = await readLessonV2(db,owner,delivered.lessonId);
  assert.equal(saved.sources.length,Number(domain));
  if(domain) assert.equal(saved.sources[0].readScope,'abstract');
  assert.deepEqual(JSON.parse(assignment.metadata).steps.flatMap(step=>step.items.map(item=>item.modality)),Array(5).fill(domain?'domain':'write'));
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM language_assignments').get().n,0);
  const restored = memoryDb(); t.after(()=>restored.sqlite.close());
  restored.sqlite.exec(buildRestoreSql(await createBackup(db,owner,now)));
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.deepEqual(await readLessonV2(restored,owner,delivered.lessonId),saved);
});
