// Default reviewed public references through the real entry points: the daily
// lease/apply path, the notebook view, and the owner's admin controls.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {memoryDb} from './d1-adapter.mjs';
import {learner,otherLearner,subject,lesson as prior,seedHistorical} from './fixtures/unified-assignment.mjs';
import {enqueue} from '../lib/ai-jobs/queue.ts';
import {leaseJobs,readJob} from '../lib/ai-jobs/lease.ts';
import {applyResult} from '../lib/ai-jobs/result.ts';
import {createRequest,parseRequest} from '../lib/requests/service.ts';
import {publicBundles,publicSharedBundleIds,publicReferenceId} from '../lib/knowledge/public-bundles.ts';
import {sha256Hex} from '../lib/hash.ts';
import {MANAGE_COOKIE,signValue} from '../lib/household.ts';

const runtime = globalThis.publicReferenceFixture = {env:{},headers:new Headers()};
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.publicReferenceFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.publicReferenceFixture.headers',context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const notebook = await import('../app/api/subjects/[id]/route.ts');
const knowledge = await import('../app/api/admin/knowledge/route.ts');
const generalExport=await import('../app/api/export/route.ts');
const adminBackup=await import('../app/api/admin/backup/route.ts');
hooks.deregister();

const now = new Date('2026-12-10T23:00:00Z'); // 00:00 Berlin, winter time
const day = '2026-12-10';
const skill = 'sk_reference';
const python = 'python-control-flow-r1';
const secret = 'synthetic-profile-secret-that-is-long-enough';
const proof = 'feedface'.repeat(8);
const client = {id:'reference-fixture',learnerIds:[learner,otherLearner],scopes:['jobs:plan'],
  purposes:['daily','request'],triggers:['scheduled','on_demand','deferred']};
const config = {runner:{name:'reference-fixture',version:'1',model:'synthetic'},kinds:['plan'],
  capabilities:['lesson-v3','roadmap-v2','adaptive-plan','source-scope-v1'],max:1};
const reference = publicBundles[python].source;
const canonical = {title:reference.title,url:reference.url,readScope:'full',retrievedAt:'2026-12-10T12:08:03.000Z',publishedAt:null};
const load = name => JSON.parse(readFileSync(new URL('../fixtures/lessons/'+name+'.json',import.meta.url)));

async function setup(t) {
  const db = memoryDb({through:'0056'});
  t.after(() => db.sqlite.close());
  db.setSqlClock(now);
  seedHistorical(db);
  db.sqlite.exec("UPDATE user SET role='learner'");
  // A legacy-style book: topic from the title backfill, skill-based framework.
  db.sqlite.prepare(`UPDATE subjects SET title='Python',goal='Viết vòng lặp ngắn',topic_key='python',ai_enabled=1,legacy_track=NULL,
    framework='{"key":"milestones","label":"Theo kỹ năng","kind":"milestones","topicKey":null}' WHERE id=?`).run(subject);
  db.sqlite.prepare("UPDATE ai_jobs SET learning_day=? WHERE id=(SELECT origin_job_id FROM learning_lessons WHERE id=?)").run(day,prior);
  db.sqlite.prepare("UPDATE learning_lessons SET assigned_date=?,completed_at=? WHERE id=?").run(day,new Date(now.getTime()-60_000).toISOString(),prior);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-reference',?,?,'whole-lesson','prior-reference','fixture','graded',?)`).run(learner,prior,new Date(now.getTime()-60_000).toISOString());
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'loops','Vòng lặp','active','user','t','t')`).run(skill,subject,learner);
  const step = db.sqlite.prepare(`INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,situation,skill_ids,requires,band,kind,status,origin,created_at,updated_at)
    VALUES(?,?,?,?,?,'Dùng range trong vòng lặp','Bài tập',?,'[]',1,'new','planned','migration','t','t')`);
  for (let index=0; index<5; index++) step.run('step-ref-'+index,learner,subject,index+1,'Vòng lặp for range '+(index+1),JSON.stringify([skill]));
  Object.assign(runtime.env,{DB:db,APP_ENV:'local',ENVIRONMENT:'local',HOUSEHOLD_GATE:'passphrase',PROFILE_COOKIE_SECRET:secret,
    HOUSEHOLD_LEGACY_PROFILE_IDS:learner+','+otherLearner,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-no-provider',KNOWLEDGE_BUNDLE_OWNER:undefined});
  await as(learner);
  return db;
}

async function as(id,manage=false) {
  const cookies = ['lh_profile='+await signValue(secret,id)];
  if (manage) cookies.push(MANAGE_COOKIE+'='+await signValue(secret,String(Math.floor(now.getTime()/1000)+3600)));
  runtime.headers = new Headers({cookie:cookies.join('; ')});
}

async function leaseFor(db,id) {
  const [lease] = await leaseJobs(db,client,{...config,jobId:id},'local',now);
  assert.equal(lease?.jobId,id);
  return {lease,context:JSON.parse((await readJob(db,id)).context_snapshot)};
}

function readingLesson(context,sources,kind='new') {
  const pkg = load('reading-d1');
  return {...pkg,contract:'lesson-package/3',knowledge:[],reasonRefs:[],kind,sources,estMinutes:context.adaptive?.minutes??pkg.estMinutes,
    targetSkills:[skill],items:pkg.items.map(item => ({...item,skills:[skill],difficulty:Math.min(item.difficulty,context.adaptive?.difficulty?.max??3),
      ...(item.rubric&&{rubric:item.rubric.map(rule=>({...rule,...(rule.skill&&{skill})}))})}))};
}

function result(context,primary) {
  return {contract:'plan-result/1',contextHash:context.contextHash,summary:'Kế hoạch giả lập',
    subjects:context.subjects.map(s=>({subjectId:s.subjectId,expectedRevision:s.revision,expectedOpenPrimaryLessonId:s.slot.openPrimaryLessonId,
      action:'assign',reason:'Bài thử',primaryLesson:primary,reviewSet:null,skillChanges:[],masteryProposals:[],requestsHandled:[],progressSummary:''})),
    explorations:[],usage:{model:'synthetic',inputTokens:0,outputTokens:0,ms:0}};
}

const daily = db => enqueue(db,{},{kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject},now);
const saved = (db,jobId) => db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE origin_job_id=?').all(jobId);
const view = async () => (await notebook.GET(new Request('http://localhost/api/subjects/'+subject+'?view=book'),{params:Promise.resolve({id:subject})})).json();
const admin = (method,body) => knowledge[method](new Request('http://localhost/api/admin/knowledge',{method,
  headers:{origin:'http://localhost','content-type':'application/json'},...(body ? {body:JSON.stringify(body)} : {})}));

test('a daily lesson cites the default reference with canonical provenance; no approval, version or network is needed', async t => {
  const db = await setup(t);
  const fetchCalls = [];
  t.mock.method(globalThis,'fetch',async (...args) => { fetchCalls.push(String(args[0])); throw new Error('no egress'); });
  assert.equal((await view()).book.knowledgeCoverage,'public-reference-default');
  const job = await daily(db);
  const {lease,context} = await leaseFor(db,job.id);
  assert.equal(context.knowledge.versionSeq,null);
  assert.deepEqual(context.knowledge.notes.map(note=>note.sourceId),[publicReferenceId(python)]);
  assert.doesNotMatch(JSON.stringify(context.knowledge),/synthetic-assignment|Người thử/);
  const applied = await applyResult(db,client,lease.jobId,lease.leaseToken,
    result(context,readingLesson(context,[{...canonical,retrievedAt:'2020-01-01T00:00:00.000Z',publishedAt:'2020'}])),false,now);
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.deepEqual(JSON.parse(saved(db,job.id)[0].payload).sources,[canonical],'metadata comes from the pinned catalog, not the model');
  assert.deepEqual(fetchCalls,[]);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM knowledge_sources').get().n,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM reviewed_public_source_grants').get().n,0);
});

test('an invented or unreviewed citation is rejected and nothing is saved', async t => {
  const db = await setup(t);
  const {lease,context} = await leaseFor(db,(await daily(db)).id);
  const invented = await applyResult(db,client,lease.jobId,lease.leaseToken,
    result(context,readingLesson(context,[{...canonical,title:'Other page',url:'https://example.test/not-reviewed'}])),false,now);
  assert.equal(invented.status,422);
  assert.equal(invented.errors[0].code,'unverified_source');
  assert.deepEqual(saved(db,lease.jobId),[]);
});

test('a stop between binding and the atomic claim saves nothing', async t => {
  const db = await setup(t);
  const {lease,context} = await leaseFor(db,(await daily(db)).id);
  const batch = db.batch;
  let paused = false;
  t.mock.method(db,'batch',statements => {
    if (!paused && statements[0]?.sql.includes('UPDATE ai_jobs SET apply_token=')) {
      paused = true;
      db.sqlite.exec("INSERT INTO reviewed_public_source_control VALUES(1,1,'owner','t')");
    }
    return batch(statements);
  });
  await assert.rejects(applyResult(db,client,lease.jobId,lease.leaseToken,result(context,readingLesson(context,[canonical])),false,now),{status:409});
  assert.equal(paused,true);
  assert.deepEqual(saved(db,lease.jobId),[]);
});

test('strict notebooks and strict requests receive no reference; supplemental requests do', async t => {
  const db = await setup(t);
  for (const [scope,requestScope,expected] of [['notebook',undefined,false],[null,'notebook',false],[null,undefined,true]]) {
    db.sqlite.prepare('UPDATE subjects SET source_scope=? WHERE id=?').run(scope,subject);
    db.setSqlClock(undefined);
    const request = await createRequest(db,{},learner,learner,parseRequest({subjectId:subject,mode:'practice',
      clientRequestId:crypto.randomUUID(),...(requestScope ? {sourceScope:requestScope} : {})}),now);
    db.setSqlClock(now);
    const jobId = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(request.id).job_id;
    const [lease] = await leaseJobs(db,client,{...config,jobId},'local',now);
    const context = lease && JSON.parse((await readJob(db,jobId)).context_snapshot);
    const ids = (context?.knowledge?.notes ?? []).map(note=>note.sourceId);
    assert.equal(ids.includes(publicReferenceId(python)),expected,JSON.stringify({scope,requestScope}));
    db.sqlite.prepare("UPDATE ai_jobs SET status='cancelled' WHERE id=?").run(jobId);
  }
});

test('admin Tri thức: the catalog shows without owner setup; only the owner can stop or restore a profile, never approve one', async t => {
  // The manage cookie expires one hour after the fixture's "now"; read it on the fixture clock, not the wall clock.
  t.mock.timers.enable({apis:['Date'],now:now.getTime()});
  const db = await setup(t);
  assert.equal((await admin('GET')).status,403,'a learner cannot open the admin section');
  await as(learner,true);
  const before = await (await admin('GET')).json();
  assert.equal(before.ownerReady,false);
  assert.equal(before.publicSourcesPaused,false);
  assert.deepEqual(before.publicBundleCatalog.map(row=>row.id),publicSharedBundleIds);
  assert.deepEqual(before.bundleProfiles,[]);
  assert.ok(before.coverage.some(row=>row.status==='public-reference-default'));
  const stop = {action:'revoke_reviewed_sources',learnerId:learner,proof};
  assert.equal((await admin('POST',stop)).status,403,'no owner binding, no write');
  for (const legacy of [{action:'approve_reviewed_sources',learnerId:learner,attestsAdultAndConsent:true,proof},
    {action:'publish_reviewed_bundle',bundleId:python,proof}])
    assert.equal((await admin('POST',legacy)).status,422,legacy.action);
  runtime.env.KNOWLEDGE_BUNDLE_OWNER = JSON.stringify({ownerId:learner,sha256:await sha256Hex(proof)});
  db.sqlite.prepare("INSERT INTO household_settings VALUES(1,?,'t')").run('a'.repeat(64));
  const ready = await (await admin('GET')).json();
  assert.equal(ready.ownerReady,true);
  assert.ok(ready.bundleProfiles.every(row=>row.optedOut===0));
  assert.equal((await admin('POST',{...stop,proof:'0'.repeat(64)})).status,403);
  assert.equal((await admin('POST',stop)).status,200);
  await as(learner);
  assert.equal((await view()).book.knowledgeCoverage,'public-sources-off');
  await as(learner,true);
  assert.equal((await admin('POST',{action:'restore_reviewed_sources',learnerId:learner,proof})).status,200);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM reviewed_public_source_grants').get().n,0);
  assert.equal((await admin('POST',{action:'set_reviewed_sources_pause',paused:true,proof})).status,200);
  assert.equal((await (await admin('GET')).json()).publicSourcesPaused,true);
  await as(learner);
  assert.equal((await view()).book.knowledgeCoverage,'public-sources-paused');
});

test('a Goal opening cites a default reference through the goal-source guard; a stop before the claim saves nothing', async t => {
  const {openNotebook} = await import('../lib/subjects/service.ts');
  const {parseSubjectInput} = await import('../lib/subjects/policy.ts');
  const {openingResult,writer} = await import('./fixtures/unified-assignment.mjs');
  const goalClient = {id:'fixture',scopes:['jobs:plan'],purposes:['daily','initial','request'],triggers:['scheduled','on_demand','deferred']};
  const input = {kinds:['plan'],capabilities:['lesson-v3','roadmap-v2','adaptive-plan','goal-assignment-v1'],max:1,runner:{name:'synthetic',version:'1',model:'fixture'}};
  for (const stop of [false,true]) {
    const db = memoryDb({through:'0056'});
    t.after(() => db.sqlite.close());
    seedHistorical(db);
    const opened = new Date('2026-03-29T08:00:00Z');
    const created = await openNotebook(db,writer,learner,learner,parseSubjectInput({title:'Python',goal:'Luyện vòng lặp for range trong Python',sensitivity:'normal'}),opened,{classifyOnOpen:true});
    // Goal notebooks keep a skill framework; the topic comes from the notebook settings.
    db.sqlite.prepare("UPDATE subjects SET topic_key='python' WHERE id=?").run(created.id);
    const row = db.sqlite.prepare('SELECT id FROM ai_jobs WHERE subject_id=?').get(created.id);
    const [lease] = await leaseJobs(db,goalClient,{...input,jobId:row.id},'test',opened);
    const context = JSON.parse((await readJob(db,row.id)).context_snapshot);
    assert.deepEqual(context.goalAssignment.openedSources.map(source=>source.id),[publicReferenceId(python)]);
    const body = openingResult(context,true);
    if (stop) {
      const batch = db.batch;
      t.mock.method(db,'batch',statements => {
        if (statements.some(statement=>statement.sql.includes('ai_apply_guards')) && !db.sqlite.prepare('SELECT 1 FROM reviewed_public_source_control').get())
          db.sqlite.exec("INSERT INTO reviewed_public_source_control VALUES(1,1,'owner','t')");
        return batch(statements);
      });
      await assert.rejects(applyResult(db,goalClient,row.id,lease.leaseToken,body,false,opened),{status:409});
      assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(row.id).n,0);
      assert.equal(db.sqlite.prepare('SELECT status FROM subjects WHERE id=?').get(created.id).status,'setup');
    } else {
      const applied = await applyResult(db,goalClient,row.id,lease.leaseToken,body,false,opened);
      assert.equal(applied.status,200,JSON.stringify(applied));
      const {payload} = db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE origin_job_id=?').get(row.id);
      assert.deepEqual(JSON.parse(payload).sources,[canonical]);
    }
  }
});

test('Goal language notebooks without a recorded topic use their structured target language only', async t => {
  const {contextExcerpt,notebookKnowledgeCoverage} = await import('../lib/knowledge/service.ts');
  const db = await setup(t);
  db.sqlite.prepare(`UPDATE subjects SET topic_key=NULL,learning_purpose='language',target_language='de-DE' WHERE id=?`).run(subject);
  const excerpt = await contextExcerpt(db,{subjectId:subject,learnerId:learner,query:'Deutsch hören und nacherzählen'});
  assert.deepEqual(excerpt.notes.map(note=>note.sourceId),[publicReferenceId('german-daily-practice-r1')]);
  assert.equal(await notebookKnowledgeCoverage(db,learner,subject),'public-reference-default');
  db.sqlite.prepare(`UPDATE subjects SET target_language='zh-CN' WHERE id=?`).run(subject);
  assert.equal(await contextExcerpt(db,{subjectId:subject,learnerId:learner,query:'Deutsch hören und nacherzählen'}),undefined);
  assert.ok((await contextExcerpt(db,{subjectId:subject,learnerId:learner,query:'HSK nghe đọc'}))?.notes.length);
  db.sqlite.prepare(`UPDATE subjects SET topic_key='custom:my-german' WHERE id=?`).run(subject);
  assert.equal(await contextExcerpt(db,{subjectId:subject,learnerId:learner,query:'HSK nghe đọc'}),undefined,'a chosen topic wins');
  db.sqlite.prepare(`UPDATE subjects SET topic_key=NULL,learning_purpose='knowledge',target_language=NULL,title='Deutsch' WHERE id=?`).run(subject);
  assert.equal(await contextExcerpt(db,{subjectId:subject,learnerId:learner,query:'Deutsch hören und nacherzählen'}),undefined,'titles are never used');
  assert.equal(await notebookKnowledgeCoverage(db,learner,subject),'needs-topic');
});


test('both actual admin download routes redact canonical profile; protected R2 recovery is isolated and restores privately',async t=>{
  const db=await setup(t);
  t.mock.timers.enable({apis:['Date'],now:now.getTime()});
  await as(learner,true);
  const marker='PRIVATE_CANONICAL_RECOVERY_CANARY', privateText='Mục tiêu học:\nLearn range\n\nLưu ý riêng:\n'+marker;
  db.sqlite.prepare(`UPDATE subjects SET profile_text=?,profile_private_layout=1,goal='Learn range' WHERE id=?`).run(privateText,subject);
  const consent={subject:'sub_fixture_private',learner:'child-consent-canary',activation:'1'.repeat(32),enabled:true,revision:'old'};
  const prefCanary={seniority:'existing',localFractionNotebookConsent:consent};
  db.sqlite.prepare('INSERT INTO learner_settings(user_id,updated,preferences) VALUES(?,1,?)').run(learner,JSON.stringify(prefCanary));
  const scrubbed=snapshot=>{
    const row=snapshot.tables.learner_settings.find(row=>row.user_id===learner);
    assert.deepEqual(JSON.parse(row.preferences),{seniority:'existing'});
  };
  const objects=new Map();
  runtime.env.BUCKET={
    async put(key,value,opts){objects.set(key,{value:String(value),opts});},
    async get(key){const entry=objects.get(key);return entry?{body:new Response(entry.value).body,
      size:entry.value.length,customMetadata:entry.opts?.customMetadata,httpMetadata:entry.opts?.httpMetadata}:null;},
    async list({prefix}){return {objects:[...objects.keys()].filter(k=>k.startsWith(prefix)).map(key=>({key})),truncated:false};},
    async delete(keys){for(const key of keys)objects.delete(key);},
  };
  const exportResult=await generalExport.GET();
  assert.equal(exportResult.status,200,await exportResult.clone().text());
  const headers='X-LH-Backup-Scope';
  assert.equal(exportResult.headers.get(headers),'redacted-ui-download');
  const snapshot=await exportResult.json();
  assert.doesNotMatch(JSON.stringify(snapshot),new RegExp(marker));
  assert.equal(snapshot.tables.subjects[0].profile_text,undefined);
  scrubbed(snapshot);
  const {buildRestoreSql}=await import('../lib/backup-contract.mjs');
  assert.throws(()=>buildRestoreSql(snapshot),/Redacted admin download/);
  const stored=await adminBackup.POST(new Request('http://localhost/api/admin/backup',{method:'POST',headers:{origin:'http://localhost'}}));
  assert.equal(stored.status,200);
  const response=await stored.json();
  assert.match(response.key,/\/backups\//);
  assert.doesNotMatch(JSON.stringify(response),/protected-profile-recovery/);
  assert.equal(objects.size,2);
  const recovery=[...objects.entries()].find(([key])=>key.includes('/protected-profile-recovery/'))?.[1];
  assert.match(recovery.value,new RegExp(marker));
  assert.doesNotMatch(objects.get(response.key).value,new RegExp(marker));
  const statusRequest=new Request('http://localhost/api/admin/backup?status=nightly');
  objects.set(response.key.split('/backups/')[0]+'/protected-profile-recovery/incomplete/t-daily-2026-03-29.json',{value:marker});
  const status=await adminBackup.GET(statusRequest);
  assert.equal(status.headers.get('Cache-Control'),'private, no-store');
  assert.deepEqual(await status.json(),{lastIncompleteDay:'2026-03-29',lastRecordedDay:null,unresolved:true});
  db.sqlite.exec("INSERT INTO backup_events(id,created_at,created_by) VALUES('daily-2026-03-30','t','system:scheduled')");
  assert.deepEqual(await (await adminBackup.GET(statusRequest)).json(),
    {lastIncompleteDay:'2026-03-29',lastRecordedDay:'2026-03-30',unresolved:false});
  const result=await adminBackup.GET();
  assert.equal(result.status,200);
  assert.equal(result.headers.get(headers),'redacted-ui-download');
  const resultSnapshot=await result.json();
  assert.doesNotMatch(JSON.stringify(resultSnapshot),new RegExp(marker));
  scrubbed(resultSnapshot);
  scrubbed(JSON.parse(recovery.value));
  // Older/misplaced objects get scrubbed despite v1 metadata or no stamp.
  const legacyRecovery=JSON.parse(recovery.value);
  legacyRecovery.tables.learner_settings.find(row=>row.user_id===learner).preferences=JSON.stringify(prefCanary);
  const legacyExport=structuredClone(resultSnapshot);
  legacyExport.tables.learner_settings.find(row=>row.user_id===learner).preferences=JSON.stringify(prefCanary);
  for(const [stamp,oldSnapshot] of [
    [undefined,legacyRecovery],
    [{uiProjection:'canonical-redaction-v1',downloadScope:'redacted-ui-download'},legacyExport],
  ]){
    objects.set('learning-hub/local/backups/zz-old-shape.json',{value:JSON.stringify(oldSnapshot),opts:{customMetadata:stamp}});
    const old=await adminBackup.GET();
    assert.equal(old.headers.get(headers),'redacted-ui-download');
    const oldResult=await old.json();
    assert.doesNotMatch(JSON.stringify(oldResult),new RegExp(marker));
    scrubbed(oldResult);
  }
  objects.set('learning-hub/local/backups/zz-old-shape.json',{value:' '.repeat(8*1024*1024+1),opts:{customMetadata:{uiProjection:'canonical-redaction-v1'}}});
  assert.equal((await adminBackup.GET()).status,409);
  const restored=memoryDb({through:'0097'});t.after(()=>restored.sqlite.close());
  restored.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo','restore@invalid.test','learner','active',1)").run(learner);
  restored.sqlite.exec(buildRestoreSql(legacyRecovery));
  assert.deepEqual(JSON.parse(restored.sqlite.prepare("SELECT preferences FROM learner_settings WHERE user_id=?").get(learner).preferences),{seniority:"existing"});
  assert.equal(restored.sqlite.prepare('SELECT profile_text FROM subjects WHERE id=?').get(subject).profile_text,privateText);
  await as(learner);
  assert.equal((await adminBackup.GET()).status,403);
  assert.equal((await adminBackup.GET(statusRequest)).status,403);
  assert.equal((await generalExport.GET()).status,403);
});


test('the planning and local reviewed-source paths receive only intended guidance, never the canonical private text',async t=>{
  const db=await setup(t);
  const marker='PRIVATE_CANONICAL_AUTHORING_CANARY';
  db.sqlite.prepare(`UPDATE subjects SET profile_text=?,profile_private_layout=1,goal='Python for range break' WHERE id=?`)
    .run('Mục tiêu học:\nPython for range break\n\nĐánh giá gần đây:\n2 câu sai\n\nLưu ý riêng:\n'+marker,subject);
  const job=await daily(db);
  const {context,lease}=await leaseFor(db,job.id);
  const visible=JSON.stringify([context,lease]);
  assert.match(visible,/Python for range break/);
  assert.doesNotMatch(visible,new RegExp(marker+'|2 câu sai'));
  assert.ok(context.knowledge.notes.some(note=>note.sourceId==='reviewed-public:'+python));
});
