import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {memoryDb} from './d1-adapter.mjs';
import {loadWorker,tick} from './fixtures/weekly-worker.mjs';
import * as weeklySchedule from '../lib/knowledge/weekly-schedule.mjs';

const originalCatalog='/lib/knowledge/public-bundle-catalog.ts';
const originalReviews='/lib/knowledge/public-rotation-reviews.ts';
const hooks=registerHooks({resolve(specifier,context,next){
  if(context.parentURL?.endsWith('/lib/knowledge/public-bundles.ts') && specifier.endsWith(originalCatalog.split('/').pop()))
    return next(new URL('./fixtures/public-bundle-catalog-rotation.mjs',import.meta.url).href,context);
  if(['/lib/knowledge/public-bundles.ts','/lib/knowledge/weekly-rotation.ts'].some(x=>context.parentURL?.endsWith(x)) &&
    specifier.endsWith(originalReviews.split('/').pop()))
    return next(new URL('./fixtures/public-rotation-reviews-fixture.mjs',import.meta.url).href,context);
  return next(specifier,context);
}});
const {publicBundles,publicReferenceSource,publicReferenceNote}=await import('../lib/knowledge/public-bundles.ts');
const {goalAssignmentWrites,trustedReadingProvenance}=await import('../lib/ai-jobs/apply/goal-assignment.ts');
const {contextExcerpt,selectedPublicEditions,selectedNotebookPublicEditions,jobKnowledgeAllowedSql}=await import('../lib/knowledge/service.ts');
const {finalizedEditionUses,planNotebookRotation,approvedRotationDiscovery,evaluateWeeklyRotations}=await import('../lib/knowledge/weekly-rotation.ts');
const {runWeeklyKnowledgeMaintenance}=await import('../lib/knowledge/weekly.ts');
hooks.deregister();

const at='2026-12-20T03:10:00.000Z', graded='2026-12-18T12:00:00.000Z',
  week='2026-12-20';
const originals=['python-control-flow-r1','python-numbers-r1','python-functions-r1','python-classes-r1'];
const replacement='python-numbers-r2';
const edition=id=>{
  const {source,topicKey}=publicBundles[id];
  return {id,topic:topicKey,url:source.url,title:source.title,readScope:source.readScope,retrievedAt:source.retrievedAt};
};

function fixture(t) {
  const db=memoryDb({through:'0094'}), sql=db.sqlite;
  t.after(()=>sql.close());
  function book(id,owner,{topic='python',scope='supplemental'}={}) {
    sql.prepare("INSERT OR IGNORE INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner','active',1)").run(owner,owner+'@example.test');
    sql.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,topic_key,source_scope,
      source_scope_review_pending,created_by,created_at,updated_at) VALUES(?,?,'PRIVATE_CANARY','PRIVATE_CANARY','reading','active','normal',?,?,0,?,'t','t')`)
      .run(id,owner,topic,scope,owner);
    return {id,learner_id:owner,topic,allowed:1};
  }
  let pastDays=0;
  async function finalize(subject,owner,id,n,{mapped=true,answered=true,completed=true,support='none',result='incorrect',
    citationId=id,attemptStatus='graded',distractor=false,multipleOpened=false,changeRevision=false}={}) {
    const assigned=new Date(Date.parse('2026-12-17')-pastDays++*86400000).toISOString().slice(0,10);
    const lesson='lesson-'+subject+'-'+n, job='job-'+lesson, attempt='attempt-'+lesson, sub='submission-'+lesson, grade='grade-'+lesson;
    sql.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,assignment_protocol,apply_token)
      VALUES(?,'plan','daily','scheduled',?,?,?,1,'succeeded',?,?,?, ?,1,?)`).run(job,owner,subject,assigned,job,graded,graded,graded,job);
    const fixed=edition(citationId);
    const payload={sources:[{url:fixed.url,title:fixed.title,retrievedAt:fixed.retrievedAt,readScope:fixed.readScope,publishedAt:null}]};
    sql.prepare(`INSERT INTO learning_lessons(id,user_id,payload,assigned_date,completed_at,updated,subject_id,package_version,template,kind,origin_job_id)
      VALUES(?,?,?,?,?,?,?,'3','reading','new',?)`).run(lesson,owner,JSON.stringify(payload),assigned,completed?graded:null,graded,subject,job);
    const source=publicReferenceSource('reviewed-public:'+id);
    const note=publicReferenceNote('reviewed-public:'+id+':n0').note;
    const prompt = distractor ? 'Ngữ liệu: Đoạn khác\n\nCâu hỏi: So sánh một ví dụ với '+note.body :
      mapped ? 'Ngữ liệu: '+note.body+'\n\nCâu hỏi: Chi tiết nào được giải thích trong đoạn trên?' : 'Chỉ dẫn xem trích dẫn ở cuối bài.';
    sql.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,payload,created_at)
      VALUES(?,'i1',?,?,'independent','recognize','short','["fixture-skill"]',1,0,'prompt',?,?)`).run(lesson,owner,subject,JSON.stringify({prompt}),graded);
    const meta={protocol:1,situation:'Read the fixture',objective:'Understand the fixture source',output:'A short answer',sourceIds:[source.id],
      steps:[{id:'one',label:'Read',reason:'Use the supplied text',items:[{id:'i1',skill:'fixture-skill',modality:'read',competency:'read'}]}]};
    const item={id:'i1',prompt,skills:['fixture-skill'],input:'short',solution:'Synthetic solution'};
    const context={goalAssignment:{openedSources:multipleOpened?[source,publicReferenceSource('reviewed-public:'+originals.find(x=>x!==id))]:[source]},
      knowledge:{notes:[note]}};
    if (distractor||!mapped||multipleOpened||citationId!==id)
      assert.deepEqual(trustedReadingProvenance(context,{template:'reading',sources:payload.sources,items:[item]},meta),[]);
    await db.batch(await goalAssignmentWrites(db,{id:job,subject_id:subject,learner_id:owner},lesson,
      {template:'reading',sources:payload.sources,items:[item]},meta,x=>x,job,
      (path,code)=>assert.fail(path+':'+code),'fixture',context));
    const {metadata}=sql.prepare("SELECT metadata FROM goal_assignments WHERE lesson_id=?").get(lesson);
    const hash=createHash('sha256').update(metadata).digest('hex');
    if(changeRevision)sql.prepare("UPDATE lesson_items SET prompt_hash='changed' WHERE lesson_id=? AND item_id='i1'").run(lesson);
    sql.prepare('UPDATE ai_jobs SET outcome=? WHERE id=?').run(JSON.stringify({
      goalAssignment:{protocol:1,delivery:{lessonId:lesson,metadataHash:hash,itemIds:['i1'],audioRefs:[]}},
      subjects:[{subjectId:subject,status:'applied',lessonIds:[lesson]}],
    }),job);
    sql.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,graded_at)
      VALUES(?,?,?,'whole-lesson',?,'hash','graded',?,?)`).run(sub,owner,lesson,sub,graded,graded);
    sql.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
      VALUES(?,?,?,?,'i1',?,'[]','recognize',1,?,?,'lesson',?,?,?,?)`).run(attempt,sub,owner,lesson,subject,answered?'PRIVATE_REPLY':'',support,attemptStatus,grade,assigned,graded);
    sql.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at) VALUES(?,?,'auto',?,0,'Synthetic feedback',?)`).run(grade,attempt,result,graded);
    return lesson;
  }
  function lease(w=week,id='one-lease'){
    sql.prepare(`INSERT INTO knowledge_weekly_runs(week,scheduled_at,status,attempts,lease,created_at,started_at) VALUES(?,?,'running',1,?,?,?)`).run(w,at,id,at,at);
  }
  return {db,sql,book,finalize,lease};
}

test('only attributable finalized real exercises count; pinned/core stay in the denominator',async t=>{
  const {db,book,finalize}=fixture(t);
  book('main','member');
  for(const [i,id] of originals.entries())await finalize('main','member',id,'bad-'+i,[
    {mapped:false},{answered:false},{support:'solution'},{result:'ungradable'},
  ][i]);
  await finalize('main','member',originals[0],'pending',{attemptStatus:'pending'});
  await finalize('main','member',originals[0],'no-completion',{completed:false});
  await finalize('main','member',originals[0],'wrong-edition',{citationId:originals[1]});
  await finalize('main','member',originals[1],'distractor',{distractor:true});
  await finalize('main','member',originals[2],'two-opened',{multipleOpened:true});
  await finalize('main','member',originals[3],'changed-revision',{changeRevision:true});
  await finalize('main','member',originals[0],'final-valid'); // wrong but real and graded.
  const uses=await finalizedEditionUses(db,originals.map(edition),at);
  assert.deepEqual([...uses.get('main')],[originals[0]]);
  const row=planNotebookRotation({allowed:true,topic:'python',active:originals.map(id=>({...edition(id),pinned:id===originals[0]})),
    used:new Set(originals.slice(0,2)),candidates:[],approvedHosts:new Set(['docs.python.org']),now:new Date(at)});
  assert.equal(row.current,4); assert.equal(row.used,2); assert.equal(row.gate,'not-ready');
  assert.equal(approvedRotationDiscovery('custom:PRIVATE_CANARY'),null);
  assert.deepEqual(approvedRotationDiscovery('python').hosts,['docs.python.org']);
});

test('three of four finalized exact exercises swap one reviewed edition, preserve peer/global/grades/history, and fence reuse',async t=>{
  const {db,sql,book,finalize,lease}=fixture(t);
  const a=book('main','member'), b=book('peer','other'), c=book('off','disabled');
  sql.exec("INSERT INTO reviewed_public_source_grants(learner_id,approved,acted_by,acted_at) VALUES('disabled',0,'owner','t')");
  for(const [i,id] of originals.slice(0,3).entries())await finalize('main','member',id,i);
  for(const [i,id] of originals.slice(0,2).entries())await finalize('peer','other',id,i);
  const history=()=>JSON.stringify(['learning_lessons','goal_assignments','submissions','attempts','grades','public_reference_editions']
    .map(table=>sql.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()));
  const before=history(), globally=await selectedPublicEditions(db);
  assert.equal(globally.has('reviewed-public:'+replacement),false);
  assert.equal((await selectedNotebookPublicEditions(db,a.id,a.learner_id,a.topic)).size,4);
  const old=await contextExcerpt(db,{subjectId:a.id,learnerId:a.learner_id,query:'Python for range break'});
  assert.ok(old.notes.some(row=>row.sourceId==='reviewed-public:python-numbers-r1'));
  lease();
  const input={books:[a,b,{...c,allowed:0}],shared:[...globally].map(x=>x.slice('reviewed-public:'.length)),
    week,lease:'one-lease',now:new Date(at),permitWrites:false};
  const trial=await evaluateWeeklyRotations(db,input);
  assert.deepEqual([trial.checked,trial.passedThreshold,trial.belowThreshold,trial.reviewedCandidates,trial.rotated],[2,1,1,1,0]);
  const live=await evaluateWeeklyRotations(db,{...input,permitWrites:true});
  assert.equal(live.rotated,1);
  const event=sql.prepare('SELECT subject_id,previous_edition,next_edition,active_count,completed_count FROM notebook_public_source_rotations').get();
  assert.deepEqual({...event},{subject_id:'main',previous_edition:'python-numbers-r1',next_edition:replacement,active_count:4,completed_count:3});
  const after=await contextExcerpt(db,{subjectId:a.id,learnerId:a.learner_id,query:'Python for range break'});
  const peer=await contextExcerpt(db,{subjectId:b.id,learnerId:b.learner_id,query:'Python for range break'});
  assert.ok(after.notes.some(row=>row.sourceId==='reviewed-public:'+replacement));
  assert.ok(!after.notes.some(row=>row.sourceId==='reviewed-public:python-numbers-r1'));
  assert.ok(!peer.notes.some(row=>row.sourceId==='reviewed-public:'+replacement));
  assert.equal((await selectedNotebookPublicEditions(db,a.id,a.learner_id,a.topic)).size,4);
  assert.deepEqual(await selectedPublicEditions(db),globally);
  const guard=sql.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed FROM
    (SELECT ? AS context_snapshot,'main' AS subject_id,'member' AS learner_id,'plan' AS kind) AS ai_jobs`);
  assert.equal(guard.get(JSON.stringify({subjects:[{subjectId:'main'}],knowledge:old})).allowed,0);
  assert.equal(guard.get(JSON.stringify({subjects:[{subjectId:'main'}],knowledge:after})).allowed,1);
  await evaluateWeeklyRotations(db,{...input,permitWrites:true});
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_rotations').get().n,1);
  assert.equal(history(),before);
  assert.equal(/PRIVATE/.test(JSON.stringify(live)),false);
});

test('zero current sources is a weekly no-op even with an approved candidate',async t=>{
  const {db,sql,book,lease}=fixture(t);
  const a=book('starter','member',{topic:'python-testing'}), empty=book('empty','other',{topic:'custom:private'}),
    declined=book('declined','noref',{topic:'python-testing'});
  sql.exec("INSERT INTO reviewed_public_source_grants(learner_id,approved,acted_by,acted_at) VALUES('noref',0,'owner','t')");
  lease();
  const globally=await selectedPublicEditions(db);
  assert.ok(!globally.has('reviewed-public:python-testing-r1'));
  assert.ok(!globally.has('reviewed-public:python-unreviewed-r1'));
  const result=await evaluateWeeklyRotations(db,{books:[a,empty,{...declined,allowed:0}],shared:[...globally].map(x=>x.slice('reviewed-public:'.length)),
    week,lease:'one-lease',now:new Date(at),permitWrites:true});
  assert.equal(result.noActiveSource,1);
  assert.equal(result.reviewedCandidates,0);
  assert.equal(result.rotated,0);
  assert.equal(result.passedThreshold,0);
  assert.deepEqual([...await selectedNotebookPublicEditions(db,a.id,a.learner_id,a.topic)],[]);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_rotations').get().n,0);
  assert.deepEqual([...await selectedNotebookPublicEditions(db,declined.id,declined.learner_id,declined.topic)],[]);
});

test('actual Workerd D1 rechecks majority and the reading fence, and backup round-trip retains only the notebook scope',async t=>{
  const {Miniflare}=await import('miniflare');
  const {createBackup}=await import('../lib/backup-store.ts');
  const {buildRestoreSql}=await import('../lib/backup-contract.mjs');
  const {db:local,sql,book,finalize,lease}=fixture(t);
  const a=book('main','member'), b=book('peer','other');
  for(const [i,id] of originals.slice(0,3).entries())await finalize(a.id,a.learner_id,id,i);
  lease();
  const defs=sql.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'rotation-synthetic',RESTORED:'rotation-restored'},compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat']});
  t.after(()=>mf.dispose());
  async function restore(db,snapshot) {
    await db.batch(defs.map(row=>db.prepare(row.sql)));
    await db.prepare(`INSERT INTO user(id,name,email,role,status,updated_at) VALUES
      ('member','Demo','member@example.test','learner','active',1),('other','Demo','other@example.test','learner','active',1)`).run();
    const commands=buildRestoreSql(snapshot).split('\n').filter(Boolean).map(val=>db.prepare(val));
    await db.batch(commands);
  }
  const db=await mf.getD1Database('DB');
  await restore(db,await createBackup(local,'member',new Date(at)));
  const shared=[...await selectedPublicEditions(db)].map(x=>x.slice('reviewed-public:'.length));
  const input={books:[a,b],shared,week,lease:'one-lease',now:new Date(at),permitWrites:true};
  const old=await contextExcerpt(db,{subjectId:a.id,learnerId:a.learner_id,query:'Python for range break'});
  const settled=await evaluateWeeklyRotations(db,input);
  assert.equal(settled.rotated,1);
  const snapshot=await createBackup(db,'member',new Date('2026-12-20T03:12:00Z'));
  assert.equal(snapshot.tables.notebook_public_source_pools.length,1);
  assert.equal(snapshot.tables.notebook_public_source_rotations.length,1);
  assert.equal(snapshot.tables.notebook_reference_exercise_provenance.length,3);
  const restored=await mf.getD1Database('RESTORED');
  await restore(restored,snapshot);
  const selected=await selectedNotebookPublicEditions(restored,a.id,a.learner_id,a.topic);
  assert.equal(selected.size,4);
  assert.ok(selected.has('reviewed-public:'+replacement));
  assert.ok(!(await selectedNotebookPublicEditions(restored,b.id,b.learner_id,b.topic)).has('reviewed-public:'+replacement));
  const post=await contextExcerpt(restored,{subjectId:a.id,learnerId:a.learner_id,query:'Python for range break'});
  const guard=restored.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed FROM
    (SELECT ? AS context_snapshot,'main' AS subject_id,'member' AS learner_id,'plan' AS kind) AS ai_jobs`);
  assert.equal((await guard.bind(JSON.stringify({subjects:[{subjectId:'main'}],knowledge:old})).first()).allowed,0);
  assert.equal((await guard.bind(JSON.stringify({subjects:[{subjectId:'main'}],knowledge:post})).first()).allowed,1);
});

test('atomic write rechecks eligibility and majority after the preflight',async t=>{
  const {db,sql,book,finalize,lease}=fixture(t);
  const a=book('main','member');
  for(const [i,id] of originals.slice(0,3).entries())await finalize(a.id,a.learner_id,id,i);
  lease();
  let raced=false;
  const wrapped={prepare:db.prepare.bind(db),batch:async statements=>{
    if(!raced&&statements[0]?.sql.includes('INSERT INTO notebook_public_source_rotations')) {
      raced=true;
      const attempt=sql.prepare("SELECT id FROM attempts ORDER BY rowid DESC LIMIT 1").get().id;
      sql.prepare("UPDATE attempts SET status='disputed' WHERE id=?").run(attempt);
    }
    return db.batch(statements);
  }};
  const scope={books:[a],shared:[...await selectedPublicEditions(db)].map(x=>x.slice('reviewed-public:'.length)),
    week,lease:'one-lease',now:new Date(at),permitWrites:true};
  const receipt=await evaluateWeeklyRotations(wrapped,scope);
  assert.equal(raced,true);
  assert.equal(receipt.passedThreshold,1,'preflight had passed');
  assert.equal(receipt.rotated,0);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_rotations').get().n,0);
});


test('0094 deploys additively after the already applied 0095 profile fence', async t=>{
  const db=memoryDb({through:'0093',rotationOverlay:false});
  t.after(()=>db.sqlite.close());
  const sql=db.sqlite;
  const before=sql.prepare("SELECT sql FROM sqlite_schema WHERE name='notebook_learn_epochs'").get();
  assert.ok(before);
  assert.equal(sql.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='notebook_public_source_pools'").get().n,0);
  sql.exec(readFileSync(new URL('../drizzle/0094_public_reference_rotation.sql',import.meta.url),'utf8'));
  assert.deepEqual(sql.prepare("SELECT sql FROM sqlite_schema WHERE name='notebook_learn_epochs'").get(),before);
  assert.equal(sql.prepare("SELECT count(*) n FROM notebook_public_source_pools").get().n,0);
  assert.equal(sql.prepare("SELECT count(*) n FROM notebook_reference_exercise_provenance").get().n,0);
});


test('actual scheduled Week needs exact opt-in, rotates one same-family supplement for 3/4, never 2/4, and remains local',async t=>{
  const worker=await loadWorker({runWeeklyKnowledgeMaintenance(db,scheduledAt,options){
    return runWeeklyKnowledgeMaintenance(db,scheduledAt,{...options,now:()=>new Date(at)});
  }},weeklySchedule);
  const flag='LH_WEEKLY_NOTEBOOK_SOURCE_ROTATION';
  async function setup() {
    const {db,sql,book,finalize}=fixture(t);
    const ready=book('ready','member'), half=book('half','peer'), privateBook=book('private','private',{scope:'notebook'}),
      implicit=book('implicit','unset',{scope:null}), declined=book('declined','noref');
    sql.exec(`INSERT INTO reviewed_public_source_grants(learner_id,approved,acted_by,acted_at) VALUES('noref',0,'owner','t')`);
    for(const [i,id] of originals.slice(0,3).entries()){
      await finalize(ready.id,ready.learner_id,id,i);
      await finalize(privateBook.id,privateBook.learner_id,id,i);
      await finalize(implicit.id,implicit.learner_id,id,i);
      await finalize(declined.id,declined.learner_id,id,i);
      if(i<2)await finalize(half.id,half.learner_id,id,i);
    }
    return {db,sql,ready,half};
  }
  for(const settings of [{},{[flag]:'1'},{[flag]:'TRUE'}]){
    const {db,sql}=await setup();
    await tick(worker,db,at,'*/5 * * * *',settings);
    assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_rotations').get().n,0);
    assert.equal(JSON.parse(sql.prepare('SELECT receipt FROM knowledge_weekly_runs').get().receipt).rotation.writesEnabled,false);
  }
  const {db,sql,ready,half}=await setup();
  const prior=sql.prepare(`SELECT (SELECT count(*) FROM learning_lessons) lessons,
    (SELECT count(*) FROM grades) grades,(SELECT count(*) FROM knowledge_sources) owner_sources`).get();
  const shared=[...await selectedPublicEditions(db)];
  await tick(worker,db,at,'*/5 * * * *',{[flag]:'true'});
  await tick(worker,db,at,'*/5 * * * *',{[flag]:'true'});
  assert.deepEqual(sql.prepare('SELECT subject_id,previous_edition,next_edition,completed_count,active_count FROM notebook_public_source_rotations').all()
    .map(x=>({...x})),[{subject_id:'ready',previous_edition:'python-numbers-r1',next_edition:replacement,completed_count:3,active_count:4}]);
  assert.deepEqual(sql.prepare(`SELECT (SELECT count(*) FROM learning_lessons) lessons,
    (SELECT count(*) FROM grades) grades,(SELECT count(*) FROM knowledge_sources) owner_sources`).get(),prior);
  // A compatible flag-off Worker continues using the committed pool and shared defaults have not changed.
  assert.ok((await selectedNotebookPublicEditions(db,ready.id,ready.learner_id,'python')).has('reviewed-public:'+replacement));
  assert.ok(!(await selectedNotebookPublicEditions(db,half.id,half.learner_id,'python')).has('reviewed-public:'+replacement));
  assert.deepEqual([...await selectedPublicEditions(db)],shared);
  const paused=await setup();
  paused.sql.exec("INSERT INTO reviewed_public_source_control VALUES(1,1,'owner','t')");
  await tick(worker,paused.db,at,'*/5 * * * *',{[flag]:'true'});
  assert.equal(paused.sql.prepare('SELECT count(*) n FROM notebook_public_source_rotations').get().n,0);
});

test('owner pause arriving after the rotation scan stops the pending receipt atomically',async t=>{
  const {db,sql,book,finalize,lease}=fixture(t);
  const a=book('main','member');
  for(const [i,id] of originals.slice(0,3).entries())await finalize('main','member',id,i);
  lease();
  let raced=false;
  const wrapped={prepare:db.prepare.bind(db),batch:async statements=>{
    if(!raced&&statements[0]?.sql.includes('INSERT INTO notebook_public_source_rotations')) {
      raced=true;
      sql.exec("INSERT INTO reviewed_public_source_control VALUES(1,1,'owner','t')");
    }
    return db.batch(statements);
  }};
  const shared=[...await selectedPublicEditions(db)].map(x=>x.slice('reviewed-public:'.length));
  const result=await evaluateWeeklyRotations(wrapped,{books:[a],shared,week,lease:'one-lease',now:new Date(at),permitWrites:true});
  assert.equal(raced,true);
  assert.equal(result.passedThreshold,1);
  assert.equal(result.rotated,0);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_pools').get().n,0);
});
