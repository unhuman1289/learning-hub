import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {memoryDb} from './d1-adapter.mjs';

test('Goal pre-send migration fences stale Workerd claims',async t=>{
  const schema=memoryDb({through:'0108'});
  t.after(()=>schema.sqlite.close());
  const {Miniflare}=await import('miniflare');
  const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'synthetic-goal-presend-migration'},compatibilityDate:'2026-05-15'});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const definitions=schema.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END,rowid`).all();
  await db.batch(definitions.map(row=>db.prepare(row.sql)));
  const day='2026-11-20', until=new Date(Date.now()+300_000).toISOString();
  const stamp=new Date(Date.now()-1000).toISOString();
  const proof='Goal daily: verified before provider send';
  const context=subjectId=>JSON.stringify({goalAssignment:{protocol:1,cutoffPolicy:'submission'},
    subjects:[{subjectId,revision:0,sourceScope:'supplemental',slot:{eligibleForPrimary:true,openPrimaryLessonId:null}}]});
  await db.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES('u','Demo','demo@example.test','learner','active',1)").run();
  const subjects=['before','unknown','timeout'];
  for(const subject of subjects){
    await db.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,created_by,created_at,updated_at,learning_purpose)
      VALUES(?,'u',?,'skill','active','Synthetic','u',?,?,'knowledge')`).bind(subject,'Synthetic '+subject,stamp,stamp).run();
    const [reason,calls]=subject==='before'?[proof,0]:[subject==='timeout'?'Goal daily: OpenAI request timed out':'Runner báo thất bại',1];
    await db.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,
      dedupe_key,created_at,updated_at,finished_at,expires_at,assignment_protocol,adaptive,lease_client_id,openai_calls,
      assignment_call_serial,error,runner,context_snapshot)
      VALUES(?,'plan','daily','scheduled','u',?,?,30,'failed',?,?,?,?,?,1,1,'openai-staging',?,?,?,'{"goalAssignmentProtocol":1}',?)`)
      .bind(subject,subject,day,'plan:daily:u:'+subject+':'+day,stamp,stamp,stamp,until,calls,calls,reason,context(subject)).run();
  }
  const parents=async()=> (await db.prepare('SELECT id FROM goal_daily_timeout_parents ORDER BY id').all()).results.map(row=>row.id);
  assert.deepEqual(await parents(),['timeout']);
  const migration=readFileSync(new URL('../drizzle/0109_goal_presend_retry.sql',import.meta.url),'utf8').replace(/^--[^\n]*\n/gm,'');
  const statements=migration.trim().split(/(?<=;)\s*(?=CREATE\s|DROP\s)/);
  assert.equal(statements.length,3);
  await db.batch(statements.map(sql=>db.prepare(sql)));
  assert.deepEqual(await parents(),['before','timeout']);
  assert.equal((await db.prepare("UPDATE ai_jobs SET error='synthetic stale writer' WHERE id='before'").run()).meta.changes,0);
  for(const subject of subjects){
    const id=subject+'-child';
    const childKey='plan:daily:u:'+subject+':'+day+':goal-timeout:r1';
    await db.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,
      dedupe_key,created_at,updated_at,expires_at,assignment_protocol,adaptive,context_snapshot)
      VALUES(?,'plan','daily','scheduled','u',?,?,30,'queued',?,?,?,?,1,1,?)`)
      .bind(id,subject,day,childKey,stamp,stamp,until,context(subject)).run();
    await db.prepare(`UPDATE ai_jobs SET status='leased',lease_client_id='openai-staging',
      lease_token_sha256='synthetic-lease',lease_expires_at=?,runner='{"goalAssignmentProtocol":1}' WHERE id=?`).bind(until,id).run();
    const reserve=()=>db.prepare('UPDATE ai_jobs SET openai_calls=openai_calls+1,assignment_call_serial=assignment_call_serial+1 WHERE id=?').bind(id).run();
    const claim=()=>db.prepare("UPDATE ai_jobs SET apply_token='goal-v1:synthetic-claim' WHERE id=?").bind(id).run();
    assert.equal((await reserve()).meta.changes,Number(subject!=='unknown'));
    assert.equal((await reserve()).meta.changes,0);
    assert.equal((await claim()).meta.changes,Number(subject!=='unknown'));
  }
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[]);
});
