// End to end with a release that ships a newer reviewed revision of one family:
// Worker cron -> weekly adoption -> reference lookup -> daily lease -> saved
// lesson citing the exact edition -> next week's receipt. The newer revision is a
// synthetic test fixture loaded through a resolve hook, never a real catalog entry.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {memoryDb} from './d1-adapter.mjs';
import {learner,otherLearner,subject,lesson as prior,seedHistorical} from './fixtures/unified-assignment.mjs';
import {loadWorker,tick} from './fixtures/weekly-worker.mjs';

const runtime = globalThis.weeklyIntegrationFixture = {env:{},headers:new Headers()};
const catalog = new URL('./fixtures/public-bundle-catalog-r2.mjs', import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='./public-bundle-catalog.ts' && context.parentURL?.endsWith('/lib/knowledge/public-bundles.ts')) return next(catalog,context);
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.weeklyIntegrationFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.weeklyIntegrationFixture.headers',context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const {publicBundles,publicSharedBundleIds,publicReferenceId,publicReferenceNoteId,selectedPublicEditionsSql} = await import('../lib/knowledge/public-bundles.ts');
const {contextExcerpt,jobKnowledgeAllowedSql,notebookKnowledgeCoverage,selectedPublicEditions} = await import('../lib/knowledge/service.ts');
const weekly = await import('../lib/knowledge/weekly.ts');
const weeklySchedule = await import('../lib/knowledge/weekly-schedule.mjs');
const {enqueue} = await import('../lib/ai-jobs/queue.ts');
const {leaseJobs,readJob} = await import('../lib/ai-jobs/lease.ts');
const {applyResult} = await import('../lib/ai-jobs/result.ts');
const {createRequest,parseRequest} = await import('../lib/requests/service.ts');
const {signValue,MANAGE_COOKIE} = await import('../lib/household.ts');
const admin = await import('../app/api/admin/knowledge/route.ts');
const {readFileSync} = await import('node:fs');
// The Worker's 00:00 Berlin daily step, run for real (other steps stay inert).
const dailyModules = Object.fromEntries(await Promise.all([['../lib/ai-jobs/queue','queue.ts'],['../lib/ai-jobs/daily-journal','daily-journal.ts'],
  ['../lib/ai-jobs/result','result.ts'],['../lib/ai-jobs/lease','lease.ts'],['../lib/ai-controls','../ai-controls.ts'],
  ['../lib/plan-schedule.mjs','../plan-schedule.mjs'],['../lib/backup-schedule.mjs','../backup-schedule.mjs']]
  .map(async ([id,file]) => [id,await import(new URL('../lib/ai-jobs/'+file,import.meta.url).href)])));
const {createBackup} = await import('../lib/backup-store.ts');
const {buildRestoreSql} = await import('../lib/backup-contract.mjs');
const {setBundleGrant} = await import('../lib/knowledge/public-bundle-owner.ts');
hooks.deregister();

const r1 = 'python-control-flow-r1', r2 = 'python-control-flow-r2';
const sunday = '2026-12-13T03:10:00Z'; // 04:10 Berlin
const saturday = new Date('2026-12-12T10:00:00Z');
const monday = new Date('2026-12-13T23:00:00Z'); // 00:00 Berlin
const day = '2026-12-13';
const skill = 'sk_reference';
const secret = 'synthetic-profile-secret-that-is-long-enough';
const client = {id:'weekly-fixture',learnerIds:[learner,otherLearner],scopes:['jobs:plan'],
  purposes:['daily','request'],triggers:['scheduled','on_demand','deferred']};
const config = {runner:{name:'weekly-fixture',version:'1',model:'synthetic'},kinds:['plan'],
  capabilities:['lesson-v3','roadmap-v2','adaptive-plan','source-scope-v1'],max:1};
const cite = id => ({title:publicBundles[id].source.title,url:publicBundles[id].source.url,readScope:'full',
  retrievedAt:new Date(publicBundles[id].source.retrievedAt).toISOString(),publishedAt:null});
const load = name => JSON.parse(readFileSync(new URL('../fixtures/lessons/'+name+'.json',import.meta.url)));

function setup(t) {
  const db = memoryDb({through:'0056'});
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  db.sqlite.exec("UPDATE user SET role='learner'");
  db.sqlite.prepare(`UPDATE subjects SET title='Python',goal='Viết vòng lặp ngắn',topic_key='python',ai_enabled=1,legacy_track=NULL,
    framework='{"key":"milestones","label":"Theo kỹ năng","kind":"milestones","topicKey":null}' WHERE id=?`).run(subject);
  db.sqlite.prepare("UPDATE ai_jobs SET learning_day=? WHERE id=(SELECT origin_job_id FROM learning_lessons WHERE id=?)").run(day,prior);
  db.sqlite.prepare("UPDATE learning_lessons SET assigned_date=?,completed_at=? WHERE id=?").run(day,new Date(monday.getTime()-60_000).toISOString(),prior);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-reference',?,?,'whole-lesson','prior-reference','fixture','graded',?)`).run(learner,prior,new Date(monday.getTime()-60_000).toISOString());
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'loops','Vòng lặp','active','user','t','t')`).run(skill,subject,learner);
  const step = db.sqlite.prepare(`INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,situation,skill_ids,requires,band,kind,status,origin,created_at,updated_at)
    VALUES(?,?,?,?,?,'Dùng range trong vòng lặp','Bài tập',?,'[]',1,'new','planned','migration','t','t')`);
  for (let index=0; index<5; index++) step.run('step-ref-'+index,learner,subject,index+1,'Vòng lặp for range '+(index+1),JSON.stringify([skill]));
  // Same topic for another profile, but strict; and a learner-typed topic.
  const book = db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,sensitivity,topic_key,source_scope,created_by,created_at,updated_at)
    VALUES(?,?,?,'skill','active','normal',?,?,?,'t','t')`);
  book.run('strict-python',otherLearner,'PRIVATE_TITLE strict','python','notebook',otherLearner);
  book.run('custom-topic',otherLearner,'PRIVATE_TITLE custom','custom:private-label','supplemental',otherLearner);
  Object.assign(runtime.env,{DB:db,APP_ENV:'local',ENVIRONMENT:'local',HOUSEHOLD_GATE:'passphrase',PROFILE_COOKIE_SECRET:secret,
    HOUSEHOLD_LEGACY_PROFILE_IDS:learner+','+otherLearner,KNOWLEDGE_BUNDLE_OWNER:undefined});
  return db;
}

function readingLesson(context,sources,name='reading-d1') {
  const pkg = load(name);
  return {...pkg,contract:'lesson-package/3',knowledge:[],reasonRefs:[],kind:'new',sources,estMinutes:context.adaptive?.minutes??pkg.estMinutes,
    targetSkills:[skill],items:pkg.items.map(item => ({...item,skills:[skill],difficulty:Math.min(item.difficulty,context.adaptive?.difficulty?.max??3),
      ...(item.rubric&&{rubric:item.rubric.map(rule=>({...rule,...(rule.skill&&{skill})}))})}))};
}
const result = (context,primary) => ({contract:'plan-result/1',contextHash:context.contextHash,summary:'Kế hoạch giả lập',
  subjects:context.subjects.map(s=>({subjectId:s.subjectId,expectedRevision:s.revision,expectedOpenPrimaryLessonId:s.slot.openPrimaryLessonId,
    action:'assign',reason:'Bài thử',primaryLesson:primary,reviewSet:null,skillChanges:[],masteryProposals:[],requestsHandled:[],progressSummary:''})),
  explorations:[],usage:{model:'synthetic',inputTokens:0,outputTokens:0,ms:0}});
const lease = async (db,jobId,now) => {
  const [leased] = await leaseJobs(db,client,{...config,jobId},'local',now);
  assert.equal(leased?.jobId,jobId);
  return {leased,context:JSON.parse((await readJob(db,jobId)).context_snapshot)};
};
const saved = (db,jobId) => db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE origin_job_id=?').all(jobId);
const query = 'Vòng lặp for range';
async function adminCatalog(now) {
  runtime.headers = new Headers({cookie:['lh_profile='+await signValue(secret,learner),
    MANAGE_COOKIE+'='+await signValue(secret,String(Math.floor(now.getTime()/1000)+3600))].join('; ')});
  const response = await admin.GET(new Request('http://localhost/api/admin/knowledge'));
  assert.equal(response.status,200);
  return Object.fromEntries((await response.json()).publicBundleCatalog.filter(row=>row.id.startsWith('python')).map(row=>[row.id,row.selected]));
}

test('scheduled adoption of a newer reviewed revision reaches a saved lesson with the exact edition', async t => {
  const worker = await loadWorker(weekly,weeklySchedule);
  const db = setup(t);
  const fetches = [];
  t.mock.method(globalThis,'fetch',async (...args) => { fetches.push(String(args[0])); throw new Error('no egress'); });
  t.mock.timers.enable({apis:['Date'],now:saturday.getTime()});

  // Shipped but not adopted: the built-in r1 stays in use, as before this release.
  assert.deepEqual((await contextExcerpt(db,{subjectId:subject,learnerId:learner,query})).notes.map(note=>note.id),[publicReferenceNoteId(r1,1)]);
  assert.deepEqual(await adminCatalog(saturday),{[r1]:true,[r2]:false});

  // A request leased before the adoption cites r1.
  // The request writer stores the literal urgency 'now'; the SQL clock is set only afterwards.
  const request = await createRequest(db,{},learner,learner,parseRequest({subjectId:subject,mode:'practice',clientRequestId:crypto.randomUUID()}),saturday);
  db.setSqlClock(saturday);
  const queuedId = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(request.id).job_id;
  const queued = await lease(db,queuedId,saturday);
  assert.deepEqual(queued.context.knowledge.notes.map(note=>note.sourceId),[publicReferenceId(r1)]);

  // Sunday 04:10 Berlin: the Worker cron adopts the newest reviewed revision.
  t.mock.timers.setTime(Date.parse(sunday)+5_000);
  await tick(worker,db,sunday);
  const run = await weekly.latestKnowledgeWeekly(db);
  assert.equal(run.status,'verified');
  const python = run.receipt.families.find(entry=>entry.family==='python-control-flow');
  assert.deepEqual([python.state,python.previousEdition,python.selectedEdition,python.changed,python.wantedNotebooks],['adopted',r1,r2,true,1]);
  assert.equal(run.receipt.measures.editionsChangedThisWeek,1);
  assert.deepEqual([run.receipt.outcomes.matched,run.receipt.outcomes['strict-own-sources'],run.receipt.outcomes['unresolved-custom-topic']],[1,1,1]);
  assert.deepEqual(await selectedPublicEditions(db),new Set(publicSharedBundleIds.filter(id=>id!==r1).map(publicReferenceId)));
  assert.deepEqual(await adminCatalog(new Date(Date.parse(sunday))),{[r1]:false,[r2]:true});

  // The job prepared with r1 is stopped safely; nothing is saved.
  await assert.rejects(applyResult(db,client,queued.leased.jobId,queued.leased.leaseToken,result(queued.context,readingLesson(queued.context,[cite(r1)])),false,saturday),
    {status:409,message:/Nguồn của công việc đã thay đổi/});
  assert.deepEqual(saved(db,queuedId),[]);

  // Monday 00:00 Berlin: the daily lesson uses r2 and saves its exact provenance.
  t.mock.timers.setTime(monday.getTime());
  db.setSqlClock(monday);
  const daily = await enqueue(db,{},{kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject},monday);
  const {leased,context} = await lease(db,daily.id,monday);
  assert.deepEqual(context.knowledge.notes.map(note=>note.id),[publicReferenceNoteId(r2,1)]);
  assert.match(context.knowledge.notes[0].body,/Bản thử nghiệm r2/);
  const body = result(context,readingLesson(context,[{...cite(r2),retrievedAt:'2020-01-01T00:00:00.000Z'}]));
  const applied = await applyResult(db,client,leased.jobId,leased.leaseToken,body,false,monday);
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.deepEqual(JSON.parse(saved(db,daily.id)[0].payload).sources,[cite(r2)],'the exact edition, from the catalog');
  assert.notDeepEqual(cite(r2),cite(r1));
  const replay = await applyResult(db,client,leased.jobId,leased.leaseToken,body,false,monday);
  assert.equal(replay.replayed,true);
  assert.equal(saved(db,daily.id).length,1,'a replay saves nothing twice');

  // Strict and unmatched notebooks never receive a reference.
  assert.equal(await contextExcerpt(db,{subjectId:'strict-python',learnerId:otherLearner,query}),undefined);
  assert.equal(await notebookKnowledgeCoverage(db,otherLearner,'strict-python'),'needs-owned-source');
  assert.equal(await contextExcerpt(db,{subjectId:'custom-topic',learnerId:otherLearner,query}),undefined);

  // The next Sunday: nothing to adopt; the saved lesson counts for r2 only.
  const next = '2026-12-20T03:10:00Z';
  t.mock.timers.setTime(Date.parse(next)+5_000);
  await tick(worker,db,next);
  const week2 = await weekly.latestKnowledgeWeekly(db);
  const family = week2.receipt.families.find(entry=>entry.family==='python-control-flow');
  assert.deepEqual([week2.week,family.state,family.selectedEdition,week2.receipt.measures.editionsChangedThisWeek],['2026-12-20','unchanged',r2,0]);
  assert.deepEqual(family.citations.map(row=>[row.id,row.savedLessons]),[[r2,1],[r1,0]]);
  assert.equal(week2.receipt.measures.savedLessonsCitingEditions,1);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM public_reference_editions').get().n,1,'only the family with demand has a row');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM knowledge_sources').get().n,0,'no stored copy anywhere');
  assert.doesNotMatch(JSON.stringify(db.sqlite.prepare('SELECT * FROM knowledge_weekly_runs').all()),/PRIVATE|private-label|synthetic-assignment/);
  assert.deepEqual(fetches,[]);
});

test('workerd D1 runs the selection and the job guard against an adopted revision', async t => {
  const {Miniflare} = await import('miniflare');
  const source = setup(t);
  const mf = new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'synthetic-weekly-editions'},compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat']});
  t.after(()=>mf.dispose());
  const db = await mf.getD1Database('DB');
  const definitions = source.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await db.batch(definitions.map(row=>db.prepare(row.sql)));
  await db.batch([
    db.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES('member','Demo','member@example.test','learner','active',1)"),
    db.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,topic_key,source_scope,source_scope_review_pending,created_by,created_at,updated_at)
      VALUES('book','member','Python','for range','skill','active','normal','python','supplemental',0,'member','t','t')`),
  ]);
  const before = await contextExcerpt(db,{subjectId:'book',learnerId:'member',query});
  assert.deepEqual(before.notes.map(note=>note.sourceId),[publicReferenceId(r1)]);
  const rev = publicBundles[r2].source;
  await db.prepare(`INSERT INTO public_reference_editions(family,edition_id,revision,topic_key,source_url,retrieved_at,version_label,previous_edition_id,adopted_week,adopted_at)
    VALUES('python-control-flow',?,2,'python',?,?,?,?,'2026-12-13','t')`).bind(r2,rev.url,rev.retrievedAt,rev.versionLabel,r1).run();
  const {results} = await db.prepare(`SELECT edition FROM (${selectedPublicEditionsSql}) WHERE edition LIKE 'python%'`).all();
  assert.deepEqual(results.map(row=>row.edition),[r2]);
  const after = await contextExcerpt(db,{subjectId:'book',learnerId:'member',query});
  assert.deepEqual(after.notes.map(note=>note.sourceId),[publicReferenceId(r2)]);
  const guard = excerpt => db.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed
    FROM (SELECT ? AS context_snapshot,'book' AS subject_id,'member' AS learner_id,'plan' AS kind) AS ai_jobs`)
    .bind(JSON.stringify({subjects:[{subjectId:'book',sourceScope:'supplemental'}],knowledge:excerpt})).first();
  assert.equal((await guard(after)).allowed,1);
  assert.equal((await guard(before)).allowed,0,'a job prepared with the previous edition is stopped');
});

test('an explicit profile stop survives backup and restore through the Worker 00:00 Berlin cron to a saved lesson', async t => {
  const worker = await loadWorker(weekly,weeklySchedule,dailyModules);
  const source = setup(t);
  const fetches = [];
  t.mock.method(globalThis,'fetch',async (...args) => { fetches.push(String(args[0])); throw new Error('no egress'); });
  t.mock.timers.enable({apis:['Date'],now:saturday.getTime()});
  assert.deepEqual((await contextExcerpt(source,{subjectId:subject,learnerId:learner,query})).notes.map(note=>note.sourceId),[publicReferenceId(r1)]);
  await setBundleGrant(source,'owner',learner,false);
  const snapshot = await createBackup(source,'admin',saturday,'learning-hub-local');

  // A fresh database for the same install: accounts first (restored separately), then the learning backup.
  const db = memoryDb({through:'0056'});
  t.after(() => db.sqlite.close());
  for (const row of source.sqlite.prepare('SELECT * FROM user').all()) {
    const keys = Object.keys(row);
    db.sqlite.prepare(`INSERT INTO user(${keys}) VALUES(${keys.map(() => '?')})`).run(...Object.values(row));
  }
  db.sqlite.exec(buildRestoreSql(snapshot,{targetDeploymentId:'learning-hub-local'}));
  assert.equal(await notebookKnowledgeCoverage(db,learner,subject),'public-sources-off');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM reviewed_public_source_control WHERE paused=1').get().n,0,'the stop was placed, so nothing else pauses');

  // Monday 00:00 Berlin: the real Worker cron queues the primary lesson; the job API saves it.
  t.mock.timers.setTime(monday.getTime());
  db.setSqlClock(monday);
  await tick(worker,db,monday.toISOString(),'0 1-5,22,23 * * *');
  const job = db.sqlite.prepare("SELECT id,trigger FROM ai_jobs WHERE kind='plan' AND purpose='daily' AND subject_id=? AND learning_day='2026-12-14'").get(subject);
  assert.equal(job?.trigger,'scheduled');
  const {leased,context} = await lease(db,job.id,monday);
  assert.equal(context.knowledge?.notes?.length ?? 0,0,'no reviewed public reference for the stopped profile');
  const applied = await applyResult(db,client,leased.jobId,leased.leaseToken,result(context,readingLesson(context,[],'deutsch-modalverb')),false,monday);
  assert.equal(applied.status,200,JSON.stringify(applied));
  const [lesson] = db.sqlite.prepare("SELECT id,payload FROM learning_lessons WHERE origin_job_id=? AND slot='primary'").all(job.id);
  assert.ok(lesson,'a saved lesson');
  assert.deepEqual(JSON.parse(lesson.payload).sources ?? [],[],'a skill lesson without any reference');
  const done = await readJob(db,job.id);
  assert.equal(done.status,'succeeded');
  assert.deepEqual(JSON.parse(done.outcome).subjects.find(row=>row.subjectId===subject).lessonIds,[lesson.id]);
  assert.deepEqual(fetches,[]);
});
