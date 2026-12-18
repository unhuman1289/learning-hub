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
const {lookupApprovedPublicRotationMetadata,pythonDocsRotationAdapter,dispatchWeeklyPublicRotationDiscovery}=await import('../lib/knowledge/public-rotation-lookup.ts');
const {goalAssignmentWrites,trustedReadingProvenance}=await import('../lib/ai-jobs/apply/goal-assignment.ts');
const {contextExcerpt,selectedPublicEditions,selectedNotebookPublicEditions,jobKnowledgeAllowedSql}=await import('../lib/knowledge/service.ts');
const {finalizedEditionUses,planNotebookRotation,approvedRotationDiscovery,evaluateWeeklyRotations}=await import('../lib/knowledge/weekly-rotation.ts');
const {runWeeklyKnowledgeMaintenance}=await import('../lib/knowledge/weekly.ts');
const {collectEligibleVersionedFeed,dispatchVersionedPublisherFeeds}=await import('../lib/knowledge/versioned-discovery.ts');
const {versionedPublisherFeeds,versionedFeedPolicy}=await import('../lib/knowledge/versioned-publisher-feeds.ts');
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
  function stored(id,{subjectId=null,topic=null,seq=1}={}){
    sql.prepare(`INSERT OR IGNORE INTO knowledge_versions(seq,id,status,created_by,reason,created_at)
      VALUES(?,?,?,'fixture','synthetic',?)`).run(seq,'fixture-'+seq,seq===1?'active':'staged',graded);
    sql.prepare(`INSERT INTO knowledge_sources(id,url,title,publisher,source_type,read_scope,retrieved_at,language,added_seq,created_by)
      VALUES(?,?,'PRIVATE_STORED','Fixture','official_doc','full',?,'en',?,'fixture')`).run(id,'https://fixture.example.test/'+id,graded,seq);
    for(const n of [id+'-1',id+'-2']){
      sql.prepare("INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq) VALUES(?,?,'Hidden','PRIVATE_NOTE',?)").run(n,id,seq);
      sql.prepare('INSERT INTO knowledge_links(note_id,subject_id,topic_key,added_seq) VALUES(?,?,?,?)').run(n,subjectId,topic,seq);
    }
  }
  function lease(w=week,id='one-lease'){
    sql.prepare(`INSERT INTO knowledge_weekly_runs(week,scheduled_at,status,attempts,lease,created_at,started_at) VALUES(?,?,'running',1,?,?,?)`).run(w,at,id,at,at);
  }
  return {db,sql,book,finalize,lease,stored};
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
  const a=book(bookLookup,'member'), b=book('peer','other'),
    c=book('sub_72345678901234567890','rust-member',{topic:'rust'});
  loadDiscoverySchema(sql);
  for(const [i,id] of originals.slice(0,3).entries())await finalize(a.id,a.learner_id,id,i);
  await finalize(c.id,c.learner_id,'rust-control-flow-r1',0);
  lease();
  const defs=sql.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'rotation-synthetic',RESTORED:'rotation-restored'},compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat']});
  t.after(()=>mf.dispose());
  async function restore(db,snapshot) {
    await db.batch(defs.map(row=>db.prepare(row.sql)));
    await db.prepare(`INSERT INTO user(id,name,email,role,status,updated_at) VALUES
      ('member','Demo','member@example.test','learner','active',1),('other','Demo','other@example.test','learner','active',1),('rust-member','Demo','rust@example.test','learner','active',1)`).run();
    const commands=buildRestoreSql(snapshot).split('\n').filter(Boolean).map(val=>db.prepare(val));
    await db.batch(commands);
  }
  const db=await mf.getD1Database('DB');
  await restore(db,await createBackup(local,'member',new Date(at)));
  const shared=[...await selectedPublicEditions(db)].map(x=>x.slice('reviewed-public:'.length));
  const input={books:[a,b],shared,week,lease:'one-lease',now:new Date(at),permitWrites:true};
  const old=await contextExcerpt(db,{subjectId:a.id,learnerId:a.learner_id,query:'Python for range break'});
  await db.prepare(`INSERT INTO public_rotation_lookup_approvals(adapter_id,policy_version,rights_class,approved_at,expires_at)
    VALUES(?,?,?,'2026-12-19T13:00:00.000Z','2026-12-31T13:00:00.000Z')`)
    .bind(pythonDocsRotationAdapter.id,pythonDocsRotationAdapter.policyVersion,pythonDocsRotationAdapter.rightsClass).run();
  const found=await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(async()=>{
    return new Response(null,{status:200,headers:{'Content-Type':'text/html'}});
  }));
  assert.equal(found.status,'verified');
  await db.prepare(`INSERT INTO public_rotation_lookup_approvals(adapter_id,policy_version,rights_class,approved_at,expires_at)
    VALUES(?,?,?,'2026-12-19T13:00:00.000Z','2026-12-31T13:00:00.000Z')`)
    .bind(rustFeed.id,versionedFeedPolicy.version,versionedFeedPolicy.rightsClass).run();
  const confirmed=await collectEligibleVersionedFeed(db,rustFeed,versionedScope(c),stampLookup,lookupOptions(async(endpoint)=>{
    assert.equal(endpoint,rustFeed.endpoint);
    return Response.json([syntheticFeedTag('1.99.0'),syntheticFeedTag('1.100.0')]);
  }));
  assert.deepEqual(confirmed.proposals?.map(p=>p.version),['1.100.0','1.99.0']);

  const settled=await evaluateWeeklyRotations(db,input);
  assert.equal(settled.rotated,1);
  const snapshot=await createBackup(db,'member',new Date('2026-12-20T03:12:00Z'));
  assert.equal(snapshot.tables.notebook_public_source_pools.length,1);
  assert.equal(snapshot.tables.notebook_public_source_rotations.length,1);
  assert.equal(snapshot.tables.notebook_reference_exercise_provenance.length,4);
  assert.equal(snapshot.tables.public_rotation_lookup_runs.length,2);
  assert.equal(snapshot.tables.public_rotation_lookup_approvals,undefined);
  assert.equal(snapshot.tables.public_rotation_lookup_approval_epochs,undefined);
  assert.equal(snapshot.tables.public_rotation_lookup_runs[0].approval_epoch,undefined);
  const restored=await mf.getD1Database('RESTORED');
  await restore(restored,snapshot);
  assert.equal((await restored.prepare("SELECT count(*) n FROM public_rotation_lookup_approvals").bind().first()).n,0);
  assert.equal((await restored.prepare("SELECT count(*) n FROM public_rotation_lookup_runs").bind().first()).n,2);
  const selected=await selectedNotebookPublicEditions(restored,a.id,a.learner_id,a.topic);
  assert.equal(selected.size,4);
  assert.ok(selected.has('reviewed-public:'+replacement));
  assert.ok(!(await selectedNotebookPublicEditions(restored,b.id,b.learner_id,b.topic)).has('reviewed-public:'+replacement));
  const post=await contextExcerpt(restored,{subjectId:a.id,learnerId:a.learner_id,query:'Python for range break'});
  const guard=restored.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed FROM
    (SELECT ? AS context_snapshot,? AS subject_id,'member' AS learner_id,'plan' AS kind) AS ai_jobs`);
  assert.equal((await guard.bind(JSON.stringify({subjects:[{subjectId:a.id}],knowledge:old}),a.id).first()).allowed,0);
  assert.equal((await guard.bind(JSON.stringify({subjects:[{subjectId:a.id}],knowledge:post}),a.id).first()).allowed,1);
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


test('stored attached and shared sources count in the complete denominator; exact half does not rotate',async t=>{
  const {db,sql,book,finalize,lease,stored}=fixture(t);
  const a=book('main','member'), peer=book('peer','different');
  for(const [i,id] of originals.slice(0,3).entries())await finalize(a.id,a.learner_id,id,i);
  stored('direct',{subjectId:a.id});
  stored('shared',{topic:'python'});
  stored('foreign',{subjectId:peer.id});
  stored('staged',{subjectId:a.id,seq:2});
  lease();
  const scope={books:[a],shared:[...await selectedPublicEditions(db)].map(x=>x.slice('reviewed-public:'.length)),
    week,lease:'one-lease',now:new Date(at),permitWrites:true};
  const held=await evaluateWeeklyRotations(db,scope);
  assert.equal(held.belowThreshold,1,'3 used of 4 catalogue + 2 distinct visible stored = exactly half');
  assert.equal(held.passedThreshold,0);
  assert.equal(held.rotated,0);
  sql.prepare("DELETE FROM knowledge_links WHERE note_id LIKE 'shared-%'").run();
  const before=sql.prepare('SELECT * FROM knowledge_sources ORDER BY id').all();
  const changed=await evaluateWeeklyRotations(db,scope);
  assert.equal(changed.rotated,1,'3 of 5 passes; staged, foreign and duplicate notes do not count as separate active sources');
  assert.deepEqual({...sql.prepare('SELECT active_count,completed_count FROM notebook_public_source_rotations').get()},
    {active_count:5,completed_count:3});
  assert.deepEqual(sql.prepare('SELECT * FROM knowledge_sources ORDER BY id').all(),before);
});

test('addition of active sources after a majority forecast fences the atomic rotation',async t=>{
  const {db,sql,book,finalize,lease,stored}=fixture(t);
  const a=book('main','member');
  for(const [i,id] of originals.slice(0,3).entries())await finalize(a.id,a.learner_id,id,i);
  lease();
  let raced=false;
  const wrapped={prepare:db.prepare.bind(db),batch:async statements=>{
    if(!raced&&statements[0]?.sql.includes('INSERT INTO notebook_public_source_rotations')){
      raced=true;
      stored('a',{subjectId:a.id});
      stored('b',{subjectId:a.id});
    }
    return db.batch(statements);
  }};
  const scope={books:[a],shared:[...await selectedPublicEditions(db)].map(x=>x.slice('reviewed-public:'.length)),
    week,lease:'one-lease',now:new Date(at),permitWrites:true};
  assert.equal((await evaluateWeeklyRotations(wrapped,scope)).rotated,0);
  assert.ok(raced);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_pools').get().n,0);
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


test('scheduled Week evaluates 3/4 and 2/4 without SDK enrollment, with writes separately gated',async t=>{
  const worker=await loadWorker({runWeeklyKnowledgeMaintenance(db,scheduledAt,options){
    return runWeeklyKnowledgeMaintenance(db,scheduledAt,{...options,now:()=>new Date(at),
      discoveryFetcher:()=>assert.fail('Weekly rotation does not need a public lookup')});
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
    const receipt=JSON.parse(sql.prepare('SELECT receipt FROM knowledge_weekly_runs').get().receipt);
    assert.equal(sql.prepare('SELECT count(*) n FROM weekly_ai_reference_consents').get().n,0);
    assert.equal(receipt.measures.scannedNotebooks,5);
    assert.equal(receipt.measures.scannedProfiles,5);
    assert.equal(receipt.rotation.passedThreshold,1);
    assert.equal(receipt.rotation.belowThreshold,1);
    assert.equal(receipt.rotation.reviewedCandidates,1);
    assert.equal(receipt.rotation.writesEnabled,false);
    assert.equal(receipt.discovery.status,'disabled');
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
const ownerLookup='member', bookLookup='sub_12345678901234567890', stampLookup=new Date(at),
  lookupScope={subjectId:bookLookup,learnerId:ownerLookup};
function grantLookup(sql, revocation=null) {
  sql.prepare(`INSERT INTO public_rotation_lookup_approvals(adapter_id,policy_version,rights_class,approved_at,expires_at,revoked_at)
    VALUES(?,?,?,'2026-12-19T13:00:00.000Z','2026-12-31T13:00:00.000Z',?)`)
    .run(pythonDocsRotationAdapter.id,pythonDocsRotationAdapter.policyVersion,pythonDocsRotationAdapter.rightsClass,revocation);
}
const lookupOptions=fetcher=>({enabled:true,clock:()=>stampLookup,fetcher});
function loadDiscoverySchema(sql){
  for(const name of ['0096_public_rotation_discovery','0097_public_rotation_approval_epoch'])
    sql.exec(readFileSync(new URL('../drizzle/'+name+'.sql',import.meta.url),'utf8'));
}


test('direct publisher lookup: 0/0, 0/4, 2/4, wrong owner, revoked rights, and global pause make zero HTTP requests',async t=>{
  const {db,sql,book,finalize}=fixture(t);
  loadDiscoverySchema(sql);
  const noFetch=()=>assert.fail('readiness and rights must block any request');
  book(bookLookup,ownerLookup,{topic:'python-testing'});
  grantLookup(sql);
  assert.equal((await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(noFetch))).status,'blocked');
  sql.prepare("UPDATE subjects SET topic_key='python' WHERE id=?").run(bookLookup);
  assert.equal((await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(noFetch))).status,'blocked');
  for(const [i,id] of originals.slice(0,2).entries())await finalize(bookLookup,ownerLookup,id,i);
  assert.equal((await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(noFetch))).status,'blocked');
  await finalize(bookLookup,ownerLookup,originals[2],2);
  assert.equal((await lookupApprovedPublicRotationMetadata(db,{...lookupScope,learnerId:'someone-else'},stampLookup,lookupOptions(noFetch))).status,'blocked');
  sql.prepare("UPDATE public_rotation_lookup_approvals SET revoked_at=?").run(at);
  assert.equal((await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(noFetch))).status,'blocked');
  sql.exec("UPDATE public_rotation_lookup_approvals SET revoked_at=NULL");
  sql.exec("INSERT INTO reviewed_public_source_control VALUES(1,1,'owner','t')");
  assert.equal((await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(noFetch))).status,'blocked');
  assert.equal(sql.prepare('SELECT count(*) n FROM public_rotation_lookup_runs').get().n,0);
});

test('3/4 exact finalized results permit one fixed metadata-only lookup across concurrent calls, never admission',async t=>{
  const {db,sql,book,finalize}=fixture(t);
  loadDiscoverySchema(sql);
  book(bookLookup,ownerLookup);
  grantLookup(sql);
  for(const [i,id] of originals.slice(0,3).entries())await finalize(bookLookup,ownerLookup,id,i);
  let calls=0;
  const fake=async(url,request)=>{
    calls++; assert.equal(url,pythonDocsRotationAdapter.url);
    assert.deepEqual([request.method,request.redirect,request.credentials,request.referrerPolicy],['HEAD','manual','omit','no-referrer']);
    assert.deepEqual(request.headers,{Accept:'text/html'});
    return new Response(null,{status:200,headers:{'Content-Type':'text/html; charset=utf-8','Last-Modified':'Thu, 17 Dec 2026 10:00:00 GMT'}});
  };
  const pair=await Promise.all(Array.from({length:2},()=>lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(fake))));
  assert.equal(calls,1);
  assert.deepEqual(pair.map(row=>row.status).sort(),['already-claimed','verified']);
  const found=pair.find(row=>row.proposal).proposal;
  assert.equal(found.disposition,'metadata-proposal');
  assert.equal(found.rights,'awaiting-reuse-review');
  assert.equal(found.lastModified,'2026-12-17T10:00:00.000Z');
  const stored=sql.prepare("SELECT metadata FROM public_rotation_lookup_runs WHERE status='verified'").get().metadata;
  assert.doesNotMatch(stored,/PRIVATE|learner|sub_/);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_rotations').get().n,0);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_pools').get().n,0);
});

test('revocation after local claim still makes zero HTTP requests; redirect cannot become accepted metadata',async t=>{
  const {db,sql,book,finalize}=fixture(t);
  loadDiscoverySchema(sql);
  book(bookLookup,ownerLookup); grantLookup(sql);
  for(const [i,id] of originals.slice(0,3).entries())await finalize(bookLookup,ownerLookup,id,i);
  let clocks=0;
  const clock=()=>{
    if(++clocks===2)sql.prepare("UPDATE public_rotation_lookup_approvals SET revoked_at=?").run(at);
    return stampLookup;
  };
  const noFetch=()=>assert.fail('rights were revoked after claim');
  assert.equal((await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,{enabled:true,clock,fetcher:noFetch})).status,'cancelled');
  assert.equal(sql.prepare("SELECT status FROM public_rotation_lookup_runs").get().status,'cancelled');
  sql.exec("DELETE FROM public_rotation_lookup_runs; UPDATE public_rotation_lookup_approvals SET revoked_at=NULL");
  let calls=0;
  const result=await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(async()=>{
    calls++;return Response.redirect('https://untrusted.invalid',302);
  }));
  assert.deepEqual({result,calls},{result:{status:'unavailable'},calls:1});
  assert.equal(sql.prepare("SELECT metadata FROM public_rotation_lookup_runs").get().metadata,null);
});

test('publisher reply cannot persist a proposal after rights are withdrawn in flight',async t=>{
  const {db,sql,book,finalize}=fixture(t);
  loadDiscoverySchema(sql);
  book(bookLookup,ownerLookup); grantLookup(sql);
  for(const [i,id] of originals.slice(0,3).entries())await finalize(bookLookup,ownerLookup,id,i);
  let calls=0;
  const result=await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(async()=>{
    calls++;
    sql.prepare("UPDATE public_rotation_lookup_approvals SET revoked_at=?").run(at);
    return new Response(null,{status:200,headers:{'Content-Type':'text/html'}});
  }));
  assert.deepEqual({result,calls},{result:{status:'cancelled'},calls:1});
  assert.equal(sql.prepare("SELECT metadata FROM public_rotation_lookup_runs").get().metadata,null);
});


test('same-field revoke/regrant or delete/reinsert while HEAD is in flight cannot revive its receipt',async t=>{
  for(const replace of [false,true]){
    const {db,sql,book,finalize}=fixture(t);
    loadDiscoverySchema(sql); book(bookLookup,ownerLookup); grantLookup(sql);
    for(const [i,id] of originals.slice(0,3).entries())await finalize(bookLookup,ownerLookup,id,i);
    let calls=0;
    const fake=async()=>{
      calls++;
      if(replace){
        sql.exec('DELETE FROM public_rotation_lookup_approvals');
        grantLookup(sql);
      }else{
        sql.prepare("UPDATE public_rotation_lookup_approvals SET revoked_at=?").run(at);
        sql.exec("UPDATE public_rotation_lookup_approvals SET revoked_at=NULL");
      }
      return new Response(null,{status:200,headers:{'Content-Type':'text/html'}});
    };
    assert.deepEqual(await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(fake)),{status:'cancelled'});
    const receipt=sql.prepare("SELECT approval_epoch,status,metadata FROM public_rotation_lookup_runs").get();
    assert.equal(receipt.metadata,null);
    assert.equal(receipt.status,'cancelled');
    assert.notEqual(receipt.approval_epoch,sql.prepare('SELECT epoch FROM public_rotation_lookup_approval_epochs').get().epoch);
    assert.deepEqual(await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(fake)),{status:'already-claimed'});
    assert.equal(calls,1);
  }
});

test('a later grant does not reuse verified metadata from a withdrawn grant',async t=>{
  const {db,sql,book,finalize}=fixture(t);
  loadDiscoverySchema(sql); book(bookLookup,ownerLookup); grantLookup(sql);
  for(const [i,id] of originals.slice(0,3).entries())await finalize(bookLookup,ownerLookup,id,i);
  let calls=0;
  const opts=lookupOptions(async()=>{
    calls++;
    return new Response(null,{status:200,headers:{'Content-Type':'text/html'}});
  });
  const ready={...lookupScope,topic:'python'};
  assert.equal((await dispatchWeeklyPublicRotationDiscovery(db,[ready],stampLookup,opts)).status,'ready-for-catalogue-review');
  sql.prepare("UPDATE public_rotation_lookup_approvals SET revoked_at=?").run(at);
  sql.exec("UPDATE public_rotation_lookup_approvals SET revoked_at=NULL");
  const noReuse=await dispatchWeeklyPublicRotationDiscovery(db,[ready],stampLookup,opts);
  assert.equal(noReuse.status,'no-verified-proposal');
  assert.equal(noReuse.proposal,undefined);
  assert.equal(calls,1,'withdrawn receipt still consumes the weekly network quota');
});


async function setupDiscoveryWeek(t){
  const scenario=fixture(t), {db,sql,book,finalize}=scenario;
  loadDiscoverySchema(sql);
  const readyA=book(bookLookup,ownerLookup), readyB=book('sub_22345678901234567890','second-owner'),
    half=book('sub_32345678901234567890','half-owner'), noConnector=book('sub_42345678901234567890','german-owner',{topic:'de-cefr'});
  for(const [i,id] of originals.slice(0,3).entries()) {
    await finalize(readyA.id,readyA.learner_id,id,i);
    await finalize(readyB.id,readyB.learner_id,id,i);
    if(i<2)await finalize(half.id,half.learner_id,id,i);
  }
  await finalize(noConnector.id,noConnector.learner_id,'german-daily-practice-r1',0);
  grantLookup(sql);
  return {...scenario,db,readyA,readyB,half,noConnector};
}
test('real weekly dispatcher defaults off; then one public proposal covers two ready books, not half or unsupported connector',async t=>{
  const offline=await setupDiscoveryWeek(t), live=await setupDiscoveryWeek(t);
  let calls=0;
  const worker=await loadWorker({runWeeklyKnowledgeMaintenance(db,scheduledAt,options){
    return runWeeklyKnowledgeMaintenance(db,scheduledAt,{...options,now:()=>stampLookup,discoveryFetcher:async(url,request)=>{
      calls++;
      assert.equal(url,pythonDocsRotationAdapter.url);
      assert.equal(request.method,'HEAD');
      return new Response(null,{status:200,headers:{'Content-Type':'text/html'}});
    }});
  }},weeklySchedule);
  const fakeEnv={ENVIRONMENT:'production',OPENAI_ENABLED:'false',LH_WEEKLY_AI_REFERENCES:'false'};
  const weeklyReceipt=db=>db.sqlite.prepare('SELECT receipt FROM knowledge_weekly_runs WHERE week=?').get(week);
  const cron = '*/5 * * * *';
  await tick(worker,offline.db,at,cron,fakeEnv);
  assert.equal(calls,0);
  assert.equal(JSON.parse(weeklyReceipt(offline.db).receipt).discovery.status,'disabled');
  const before=JSON.stringify(live.sql.prepare('SELECT * FROM learning_lessons ORDER BY id').all());
  await Promise.all(Array.from({length:2},()=>tick(worker,live.db,at,cron,{...fakeEnv,LH_WEEKLY_PUBLIC_DISCOVERY_PROPOSALS:'true'})));
  assert.equal(calls,1);
  const {discovery}=JSON.parse(weeklyReceipt(live.db).receipt);
  assert.deepEqual({ ...discovery, proposal:undefined }, {
    status:'ready-for-catalogue-review',readyNotebooks:3,noApprovedConnector:1,coveredNotebooks:2,verifiedProposalNotebooks:2,proposal:undefined,
  });
  assert.equal(discovery.proposal.disposition,'metadata-proposal');
  assert.equal(discovery.proposal.rights,'awaiting-reuse-review');
  assert.doesNotMatch(JSON.stringify(discovery),/PRIVATE|member|sub_123456/);
  assert.equal(JSON.stringify(live.sql.prepare('SELECT * FROM learning_lessons ORDER BY id').all()),before);
  assert.equal(live.sql.prepare('SELECT count(*) n FROM notebook_public_source_rotations').get().n,0);
  const scope=book=>({subjectId:book.id,learnerId:book.learner_id,topic:book.topic});
  const cached=await dispatchWeeklyPublicRotationDiscovery(live.db,
    [live.readyB,live.half,live.noConnector].map(scope),stampLookup,
    {enabled:true,clock:()=>stampLookup,fetcher:()=>assert.fail('share the public metadata without another request')});
  assert.equal(cached.verifiedProposalNotebooks,1,'even a supplied unready half-book is not cleared to use cached metadata');
  assert.equal(cached.proposal.url,pythonDocsRotationAdapter.url);
  assert.equal(calls,1);
});


const [pythonFeed,rustFeed,sdkFeed]=versionedPublisherFeeds;
const syntheticFeedTag=name=>({name,commit:{sha:'ab'.repeat(20)},body:'HIDE_PRIVATE_META'});
const versionedScope=book=>({subjectId:book.id,learnerId:book.learner_id,topic:book.topic});
function approveFeed(sql,feed){
  sql.prepare(`INSERT INTO public_rotation_lookup_approvals(adapter_id,policy_version,rights_class,approved_at,expires_at)
    VALUES(?,?,?,'2026-12-19T13:00:00.000Z','2026-12-31T13:00:00.000Z')`)
    .run(feed.id,versionedFeedPolicy.version,versionedFeedPolicy.rightsClass);
}
function selectPythonFeedEdition(sql,book) {
  sql.prepare(`INSERT INTO notebook_public_source_pools(subject_id,learner_id,topic_key,editions,updated_at) VALUES(?,?,'python',?,?)`)
    .run(book.id,book.learner_id,JSON.stringify(['python-control-flow-r2',...originals.slice(1)]),at);
}

test('versioned feeds: exact zero/half/ungranted/pinned-family block locally; regrant cannot preserve a response',async t=>{
  const {db,sql,book,finalize}=fixture(t);loadDiscoverySchema(sql);
  const a=book(bookLookup,ownerLookup), noSource=book('sub_22345678901234567890','different',{topic:'python-testing'});
  selectPythonFeedEdition(sql,a);
  const fail=()=>assert.fail('local denied feed cannot leave Learn');
  assert.equal((await collectEligibleVersionedFeed(db,pythonFeed,versionedScope(noSource),stampLookup,lookupOptions(fail))).status,'blocked');
  await finalize(a.id,a.learner_id,'python-control-flow-r2',0);
  await finalize(a.id,a.learner_id,originals[1],1);
  approveFeed(sql,pythonFeed);
  assert.equal((await collectEligibleVersionedFeed(db,pythonFeed,versionedScope(a),stampLookup,lookupOptions(fail))).status,'blocked');
  await finalize(a.id,a.learner_id,originals[2],2);
  sql.prepare("UPDATE public_rotation_lookup_approvals SET revoked_at=? WHERE adapter_id=?").run(at,pythonFeed.id);
  assert.equal((await collectEligibleVersionedFeed(db,pythonFeed,versionedScope(a),stampLookup,lookupOptions(fail))).status,'blocked');
  sql.prepare("UPDATE public_rotation_lookup_approvals SET revoked_at=NULL WHERE adapter_id=?").run(pythonFeed.id);
  let calls=0;
  const result=await collectEligibleVersionedFeed(db,pythonFeed,versionedScope(a),stampLookup,lookupOptions(async()=>{
    calls++;
    sql.prepare("UPDATE public_rotation_lookup_approvals SET revoked_at=? WHERE adapter_id=?").run(at,pythonFeed.id);
    sql.prepare("UPDATE public_rotation_lookup_approvals SET revoked_at=NULL WHERE adapter_id=?").run(pythonFeed.id);
    return Response.json([syntheticFeedTag('v3.14.12')]);
  }));
  assert.deepEqual(result,{status:'cancelled'});
  assert.equal(calls,1);
  assert.equal(sql.prepare("SELECT metadata FROM public_rotation_lookup_runs WHERE adapter_id=?").get(pythonFeed.id).metadata,null);
  assert.equal((await collectEligibleVersionedFeed(db,pythonFeed,versionedScope(a),stampLookup,lookupOptions(fail))).status,'already-claimed');
});

test('both publisher lanes recheck all current sources: a public-only majority or disputed proof sends zero requests',async t=>{
  const {db,sql,book,finalize,stored}=fixture(t);loadDiscoverySchema(sql);
  const a=book(bookLookup,ownerLookup);
  selectPythonFeedEdition(sql,a);
  const aLesson=await finalize(a.id,a.learner_id,'python-control-flow-r2',0);
  await finalize(a.id,a.learner_id,originals[1],1);
  await finalize(a.id,a.learner_id,originals[2],2);
  grantLookup(sql);approveFeed(sql,pythonFeed);
  stored('own-direct',{subjectId:a.id});
  stored('shared-topic',{topic:'python'});
  const never=()=>assert.fail('lower-bound evidence must block a real request');
  const deny=async()=>{
    assert.equal((await lookupApprovedPublicRotationMetadata(db,lookupScope,stampLookup,lookupOptions(never))).status,'blocked');
    assert.equal((await collectEligibleVersionedFeed(db,pythonFeed,versionedScope(a),stampLookup,lookupOptions(never))).status,'blocked');
  };
  await deny(); // 3 public final results / 6 current sources is exactly half.
  sql.prepare("DELETE FROM knowledge_links WHERE note_id LIKE 'own-direct-%'").run();
  sql.prepare(`INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,status,created_at)
    VALUES('unsafe','attempt-'||?,'grade-'||?, ?,?,'other','synthetic','open',?)`).run(aLesson,aLesson,a.learner_id,a.learner_id,at);
  await deny(); // An open dispute is not proof even if the cached attempt status says graded.
  assert.equal(sql.prepare('SELECT count(*) n FROM public_rotation_lookup_runs').get().n,0);
});

test('actual versioned Worker uses two shared fixed tag feeds, verified cached SDK without network, and leaves sources dormant',async t=>{
  const {db,sql,book,finalize}=fixture(t);loadDiscoverySchema(sql);
  const a=book(bookLookup,ownerLookup), another=book('sub_22345678901234567890','another'),
    half=book('sub_32345678901234567890','half'), rust=book('sub_42345678901234567890','rust',{topic:'rust'}),
    sdk=book('sub_52345678901234567890','sdk',{topic:'ai'}), german=book('sub_62345678901234567890','german',{topic:'de-cefr'});
  for(const py of [a,another,half])selectPythonFeedEdition(sql,py);
  for(const [i,id] of ['python-control-flow-r2',...originals.slice(1,3)].entries()){
    for(const py of [a,another])await finalize(py.id,py.learner_id,id,i);
    if(i<2)await finalize(half.id,half.learner_id,id,i);
  }
  await finalize(rust.id,rust.learner_id,'rust-control-flow-r1',0);
  await finalize(sdk.id,sdk.learner_id,'ai-openai-agents-sdk-basics-r1',0);
  await finalize(german.id,german.learner_id,'german-daily-practice-r1',0);
  for(const feed of versionedPublisherFeeds)approveFeed(sql,feed);
  sql.prepare("INSERT INTO weekly_ai_reference_runs VALUES(?,'verified',?,2)").run(week,'2026-12-19T13:00:00.000Z');
  for(const [i,v] of ['0.11.0','0.12.0'].entries())
    sql.prepare("INSERT INTO weekly_ai_references VALUES(?,?,?,?,?)").run(i+1,'v'+v,
      'https://github.com/openai/openai-agents-python/releases/tag/v'+v,'2026-12-18T12:00:00.000Z','2026-12-19T13:00:00.000Z');
  const rawBefore=JSON.stringify(sql.prepare('SELECT * FROM notebook_public_source_pools ORDER BY subject_id').all());
  const requested=[];
  const fetcher=async url=>{
    requested.push(url);
    if(url===pythonFeed.endpoint)return Response.json(['v3.14.12','v3.14.13'].map(syntheticFeedTag));
    if(url===rustFeed.endpoint)return Response.json(['1.99.0','1.100.0'].map(syntheticFeedTag));
    return assert.fail('only two fixed endpoints permitted, SDK uses the verified local cache');
  };
  const worker=await loadWorker({runWeeklyKnowledgeMaintenance(db,scheduledAt,o){
    return runWeeklyKnowledgeMaintenance(db,scheduledAt,{...o,now:()=>stampLookup,discoveryFetcher:fetcher});
  }},weeklySchedule);
  const flags={LH_WEEKLY_VERSIONED_PUBLIC_FEEDS:'true',LH_WEEKLY_PUBLIC_DISCOVERY_PROPOSALS:'true'};
  await tick(worker,db,at,'*/5 * * * *',flags);
  await tick(worker,db,at,'*/5 * * * *',flags);
  assert.deepEqual(requested,[pythonFeed.endpoint,rustFeed.endpoint]);
  const receipt=JSON.parse(sql.prepare("SELECT receipt FROM knowledge_weekly_runs WHERE week=?").get(week).receipt);
  assert.equal(receipt.discovery.status,'disabled','new feed replaces old fixed HEAD path even when both flags were set');
  assert.deepEqual(receipt.versionedDiscovery.feeds.map(x=>[x.topic,x.forecastNotebooks,x.verifiedProposalNotebooks,x.proposals.map(p=>p.version)]),[
    ['python',2,2,['3.14.13','3.14.12']],['rust',1,1,['1.100.0','1.99.0']],['ai',1,1,['0.12.0','0.11.0']],
  ]);
  assert.equal(receipt.versionedDiscovery.noApprovedConnector,1);
  assert.equal(receipt.versionedDiscovery.readyNotebooks,5);
  assert.doesNotMatch(JSON.stringify(receipt.versionedDiscovery),/PRIVATE|sub_|@example/);
  assert.equal(JSON.stringify(sql.prepare('SELECT * FROM notebook_public_source_pools ORDER BY subject_id').all()),rawBefore);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_rotations').get().n,0);
  const cached=await dispatchVersionedPublisherFeeds(db,[a,another,half,german].map(versionedScope),stampLookup,
    lookupOptions(()=>assert.fail('each feed is shared at most once in a Berlin week')));
  assert.equal(cached.feeds[0].verifiedProposalNotebooks,2);
});

test('versioned transport rechecks clock after held D1: tick cutoff and exact grant expiry both send zero requests',async t=>{
  for(const [scenario,releaseAt,expires] of [
    ['scheduled tick cutoff','2026-12-20T03:20:00.000Z','2026-12-31T13:00:00.000Z'],
    ['grant expiry','2026-12-20T03:10:30.000Z','2026-12-20T03:10:30.000Z'],
    ['regressing clock','2026-12-20T03:10:00.000Z','2026-12-31T13:00:00.000Z'],
    ['still authorized','2026-12-20T03:10:29.000Z','2026-12-20T03:10:30.000Z'],
  ]){
    const {db,sql,book,finalize}=fixture(t);loadDiscoverySchema(sql);
    const a=book(bookLookup,ownerLookup);selectPythonFeedEdition(sql,a);
    for(const [i,id] of ['python-control-flow-r2',...originals.slice(1,3)].entries())
      await finalize(a.id,a.learner_id,id,i);
    approveFeed(sql,pythonFeed);
    sql.prepare('UPDATE public_rotation_lookup_approvals SET expires_at=? WHERE adapter_id=?').run(expires,pythonFeed.id);
    let clock=new Date('2026-12-20T03:10:01.000Z'), calls=0;
    const entered=Promise.withResolvers(), release=Promise.withResolvers();
    const heldDb={...db,prepare(query){
      const statement=db.prepare(query);
      if(!query.includes('AS authorized_until'))return statement;
      const wrapped={...statement,bind(...parameters){statement.bind(...parameters);return wrapped;},async first(){
        const row=await statement.first();
        assert.equal(row?.authorized_until,expires,'D1 did authorize at its earlier instant');
        entered.resolve();
        await release.promise;
        return row;
      }};
      return wrapped;
    }};
    const work=collectEligibleVersionedFeed(heldDb,pythonFeed,versionedScope(a),stampLookup,{
      enabled:true,clock:()=>clock,fetcher:async()=>{calls++;return Response.json([syntheticFeedTag('v3.14.13')]);},
    });
    try { await Promise.race([entered.promise,work.then(()=>assert.fail('preflight did not reach held D1'))]); }
    finally {clock=new Date(releaseAt);release.resolve();}
    const result=await work, expected=scenario==='still authorized'?'verified':'cancelled';
    assert.equal(result.status,expected,scenario);
    assert.equal(calls,expected==='verified'?1:0,scenario);
    const journal=sql.prepare('SELECT status,metadata FROM public_rotation_lookup_runs WHERE adapter_id=?').get(pythonFeed.id);
    assert.equal(journal?.status,expected,scenario);
    if(expected==='cancelled')assert.equal(journal.metadata,null,scenario);
    else assert.equal(result.proposals[0].retrievedAt,releaseAt,'receipt records true dispatch time');
  }
});
