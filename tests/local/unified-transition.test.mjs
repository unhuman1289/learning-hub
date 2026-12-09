import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { build } from 'esbuild';
import { memoryDb } from '../d1-adapter.mjs';
import { day, languageGoal, learner, now, openingResult, seedHistorical, writer } from '../fixtures/unified-assignment.mjs';
import { createSubject } from '../../lib/subjects/service.ts';
import { parseSubjectInput } from '../../lib/subjects/policy.ts';
import { queueDaily, recoverInitialPlans } from '../../lib/ai-jobs/queue.ts';
import { applyResult } from '../../lib/ai-jobs/result.ts';
import { leaseJobs, readJob } from '../../lib/ai-jobs/lease.ts';
import { signValue } from '../../lib/household.ts';
import { createBackup } from '../../lib/backup-store.ts';
import { buildRestoreSql } from '../../lib/backup-contract.mjs';

const baselineSha='a2cac898e5ecc8ad6be31b46d4eec13a3f9169d4';
const archive=mkdtempSync(join(tmpdir(),'lh-goal-transition-'));
after(()=>rmSync(archive,{recursive:true,force:true}));
execFileSync('tar',['-xf','-','-C',archive],{input:execFileSync('git',['archive',baselineSha],{maxBuffer:24_000_000})});
symlinkSync(fileURLToPath(new URL('../../node_modules',import.meta.url)),join(archive,'node_modules'),'dir');
const {outputFiles:[compiled]}=await build({bundle:true,format:'esm',platform:'node',write:false,packages:'external',jsx:'automatic',
  stdin:{resolveDir:archive,loader:'tsx',contents:`
    export {queueDaily,recoverInitialPlans} from './lib/ai-jobs/queue.ts';
    import {NotebookPlanRequest} from './app/hub/notebook/skill-plan-request.tsx';
    import {renderToStaticMarkup} from 'react-dom/server';
    export const status = (plan) => renderToStaticMarkup(<NotebookPlanRequest subjectId="fixture" plan={plan}
      language={true} slow={false} blocked={false} onSaved={()=>{}} />);
  `}});
const frozenFile=join(archive,'transition.mjs');
writeFileSync(frozenFile,compiled.text);
const baseline=await import(pathToFileURL(frozenFile).href);

const platform={env:{},headers:new Headers()};
globalThis.goalTransitionFixture=platform;
const hooks=registerHooks({
  resolve(specifier,context,next) {
    if(specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.goalTransitionFixture.env',context);
    if(specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.goalTransitionFixture.headers',context);
    try {return next(specifier,context);}
    catch(error) {
      if(error.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!/\.[a-z]+$/i.test(specifier)) return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const skillPlan=await import('../../app/api/subjects/[id]/skill-plan/route.ts');
const adminJobs=await import('../../app/api/admin/ai-jobs/route.ts');
const notebookBook=await import('../../app/api/subjects/[id]/route.ts');
hooks.deregister();

const overlapMigrations=['0052_goal_writer_boundaries.sql','0053_speaking_self_declarations.sql','0054_source_scope.sql'];
const scopes={id:'synthetic',scopes:['jobs:plan'],purposes:['daily','initial'],triggers:['scheduled','on_demand']};
const runner={name:'synthetic',version:'1',model:'fixture'};
const capabilities=['lesson-v3','roadmap-v2','adaptive-plan','language-plan-v1','goal-assignment-v1'];
const rowFor=(db,target)=>db.sqlite.prepare(
  "SELECT id,assignment_protocol,journey_version,language_plan,status,dedupe_key FROM ai_jobs WHERE subject_id=? AND kind='plan' ORDER BY rowid"
).all(target).map(row=>({...row}));
const create=(db,title,goalOpening=false)=>createSubject(db,learner,learner,parseSubjectInput({title,goal:languageGoal}),now,{goalOpening});

test('reader rollout applies the documented migrations in order to the live schema', async t=>{
  const live=memoryDb({through:'0049'}); t.after(()=>live.sqlite.close());
  seedHistorical(live);
  const old=live.sqlite.prepare('SELECT * FROM learning_lessons').get();
  const runbook=readFileSync(new URL('../../docs/ops/GOAL-ASSIGNMENT.md',import.meta.url),'utf8');
  const step=runbook.split('\n').find(line=>line.startsWith('2. Để trống'));
  const files=[...step.matchAll(/`(005[0-4]_[^`]+\.sql)`/g)].map(match=>match[1]);
  assert.deepEqual(files,['0050_language_journeys.sql','0051_goal_assignment.sql',...overlapMigrations]);
  for(const file of files) live.sqlite.exec(readFileSync(new URL('../../drizzle/'+file,import.meta.url),'utf8'));
  assert.deepEqual(live.sqlite.prepare('SELECT * FROM learning_lessons').get(),old);
  assert.deepEqual(live.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  await queueDaily(live,{},now);
  assert.equal(live.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE assignment_protocol=1').get().n,0);
});

test('with switches empty the live and migrated schedules issue the same v1 job and lease context',async t=>{
  const target='sub_05400000000000000008';
  for(const [schedule,through] of [[baseline.queueDaily,'0049'],[queueDaily,'0054']]) {
    const db=memoryDb({through}); t.after(()=>db.sqlite.close()); seedHistorical(db);
    db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,learning_purpose,target_language,
      created_by,created_at,updated_at) VALUES(?,?,'Lịch thử trước thí điểm','skill','active',?,'language','de-DE',?,'t','t')`)
      .run(target,learner,languageGoal,learner);
    db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,
      created_at,updated_at,expires_at,language_plan) VALUES('job_05400000000000000009','plan','daily','scheduled',?,?,
      '2026-03-28',40,'succeeded','fixture:preview','t','t','2099',1)`).run(learner,target);
    db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,slot,skill,job_id,scenario,est_minutes,created_at)
      VALUES('la_05400000000000000009',?,?,'2026-03-28','primary','speak','job_05400000000000000009','{}',4,'t')`).run(learner,target);
    await schedule(db,{},now);
    const fields=through==='0054' ? 'language_plan,journey_version,assignment_protocol' : 'language_plan,0 journey_version,0 assignment_protocol';
    const fresh=db.sqlite.prepare(`SELECT id,${fields},status FROM ai_jobs WHERE subject_id=? AND learning_day=?`).get(target,day);
    assert.deepEqual({...fresh,id:'new'},{id:'new',language_plan:1,journey_version:0,assignment_protocol:0,status:'queued'});
    if(through==='0054') {
      const [lease]=await leaseJobs(db,scopes,{kinds:['plan'],jobId:fresh.id,max:1,runner,capabilities:capabilities.filter(value=>value!=='goal-assignment-v1')},'test',now);
      assert.equal(lease.jobId,fresh.id);
      assert.equal(JSON.parse((await readJob(db,fresh.id)).context_snapshot).languagePlan.protocol,1);
    }
  }
});

test('a live recovery sweep overlapping an opening cannot take the goal identity after migration',async t=>{
  const db=memoryDb({through:'0051'}); t.after(()=>db.sqlite.close()); seedHistorical(db);
  // The historical 0051 opening intent cannot use the contemporary 0054 INSERT.
  const oldRace={id:'sub_05400000000000000998'};
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,goal,status,ai_enabled,created_by,created_at,updated_at,opening_brief,opening_protocol)
    VALUES(?,?,'Lượt bị worker cũ giành','skill',?,'setup',0,?,'t','t',?,1)`).run(oldRace.id,learner,languageGoal,learner,languageGoal);
  await baseline.recoverInitialPlans(db,{},now);
  const [wrong]=rowFor(db,oldRace.id);
  assert.equal(wrong.assignment_protocol,0);
  assert.equal(wrong.status,'queued');
  for(const file of overlapMigrations) db.sqlite.exec(readFileSync(new URL('../../drizzle/'+file,import.meta.url),'utf8'));
  assert.deepEqual(rowFor(db,oldRace.id),[{...wrong,status:'cancelled'}]);
  const fresh=await create(db,'Mở trong lúc hai Worker giao nhau',true);
  const oldBook=await create(db,'Mở theo hợp đồng cũ');
  await baseline.recoverInitialPlans(db,{},now);
  assert.deepEqual(rowFor(db,fresh.id),[]);
  // After overlap ends, the compatible sweep drains both durable opening intents with creation off.
  await recoverInitialPlans(db,{},now);
  const recovered=rowFor(db,oldRace.id);
  assert.deepEqual(recovered.map(row=>[row.assignment_protocol,row.status]),[[0,'cancelled'],[1,'queued']]);
  assert.equal(recovered[0].id,wrong.id);
  assert.deepEqual(rowFor(db,fresh.id).map(row=>[row.assignment_protocol,row.status]),[[1,'queued']]);
  assert.deepEqual(rowFor(db,oldBook.id).map(row=>[row.assignment_protocol,row.status]),[[0,'queued']]);
  await baseline.recoverInitialPlans(db,{},now);
  await recoverInitialPlans(db,{},now);
  assert.deepEqual(rowFor(db,oldRace.id),recovered);
  const restored=memoryDb(); t.after(()=>restored.sqlite.close());
  restored.sqlite.exec(buildRestoreSql(await createBackup(db,learner,now)));
  assert.deepEqual(rowFor(restored,oldRace.id),recovered);
  assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('authorized retry is reused by fresh management aliases and the cached skill client sees the verified lesson',async t=>{
  const db=memoryDb(); t.after(()=>db.sqlite.close()); seedHistorical(db);
  t.mock.timers.enable({apis:['Date'],now});
  const owner=learner;
  const target='sub_05400000000000000006';
  const admin='synthetic-transition-admin';
  db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Admin','admin@example.test','admin','active',1)").run(admin);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,learning_purpose,
    target_language,created_by,created_at,updated_at) VALUES(?,?,'Lịch thử','skill','active',?,'AI',1,'language','de-DE',?,'t','t')`).run(target,owner,languageGoal,owner);
  const skill='sk_fixtureTransition';
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'transition','Xác nhận lịch','active','user','t','t')`).run(skill,target,owner);
  Object.assign(platform.env,{...writer,DB:db,HOUSEHOLD_GATE:'passphrase',PROFILE_COOKIE_SECRET:'transition-demo-cookie-secret-32-only',
    HOUSEHOLD_LEGACY_PROFILE_IDS:owner+','+admin,OPENAI_ENABLED:'true',SPEAKING_ENABLED:'false'});
  const signIn=async id=>{
    const secret=platform.env.PROFILE_COOKIE_SECRET;
    const profile='lh_profile='+await signValue(secret,id);
    const manage=id===admin ? '; lh_manage='+await signValue(secret,String(Math.floor(+now/1000)+3600)) : '';
    platform.headers=new Headers({cookie:profile+manage});
  };
  const origin='http://localhost';
  const params={params:Promise.resolve({id:target})};
  const skillUrl=origin+'/api/subjects/'+target+'/skill-plan';
  const requestId1=crypto.randomUUID(), requestId2=crypto.randomUUID(), requestId3=crypto.randomUUID();
  await signIn(admin);
  const manage=async (requestId,splitSkills=false)=>{
    const response=await adminJobs.POST(new Request(origin+'/api/admin/ai-jobs',{method:'POST',
      headers:{origin},body:JSON.stringify({purpose:'daily',learnerId:owner,subjectId:target,requestId,...(splitSkills?{splitSkills:true}:{})})}));
    assert.equal(response.status,200,await response.clone().text());
    return (await response.json()).job;
  };
  const original=await manage(requestId1);
  db.sqlite.prepare("UPDATE ai_jobs SET status='failed',finished_at=?,error='Synthetic failure' WHERE id=?").run(now.toISOString(),original.id);
  assert.equal((await queueDaily(db,platform.env,now,[target])).failed,0);
  const [,replacement]=rowFor(db,target);
  assert.equal(replacement.dedupe_key, rowFor(db,target)[0].dedupe_key+':r1');
  assert.equal(replacement.status,'queued');
  assert.equal((await manage(requestId1)).id,original.id);
  assert.equal((await manage(requestId2)).id,replacement.id);
  delete platform.env.GOAL_ASSIGNMENT_WRITER;
  assert.equal((await manage(requestId3,true)).id,replacement.id);
  await signIn(owner);
  const queued=(await (await skillPlan.GET(new Request(skillUrl),params)).json()).plan;
  assert.match(baseline.status(queued),/Đang soạn bài/);
  const [lease]=await leaseJobs(db,scopes,{kinds:['plan'],jobId:replacement.id,max:1,runner,capabilities},'test',now);
  const context=JSON.parse((await readJob(db,replacement.id)).context_snapshot);
  const result=openingResult(context,false);
  const [entry]=result.subjects;
  entry.skillChanges=[];
  delete entry.openingSteps;
  entry.primaryLesson.kind='new';
  entry.primaryLesson.targetSkills=[skill];
  for(const item of entry.primaryLesson.items) {
    item.skills=[skill];
    for(const criterion of item.rubric) criterion.skill=skill;
  }
  for(const mapping of result.goalAssignment.scenario.steps.flatMap(step=>step.items)) mapping.skill=skill;
  const applied=await applyResult(db,scopes,replacement.id,lease.leaseToken,result,false,now);
  assert.equal(applied.status,200,JSON.stringify(applied));
  const delivered=applied.outcome.goalAssignment.delivery.lessonId;
  for(const method of ['GET','POST']) {
    const response=await skillPlan[method](new Request(skillUrl,{method,headers:{origin}}),params);
    assert.equal(response.status,200,await response.clone().text());
    const {plan}=await response.json();
    assert.equal(plan.id,replacement.id);
    assert.deepEqual(plan.lessonIds,[delivered]);
    assert.match(baseline.status(plan),/Hôm nay đã có bài/);
  }
  const boot=await notebookBook.GET(new Request(origin+'/api/subjects/'+target+'?view=book'),params);
  assert.equal(boot.status,200,await boot.clone().text());
  const data=await boot.json();
  assert.match(baseline.status(data.languagePlan??data.book.nightly),/Hôm nay đã có bài/);
  assert.deepEqual(data.book.nightly.lessonIds,[delivered]);
});
