import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {memoryDb} from './d1-adapter.mjs';
import {learner,otherLearner,subject,lesson,seedHistorical,seedLibrarySource,openingResult} from './fixtures/unified-assignment.mjs';
import {detectNotebookOnly,sourceScopeCapability,sourceHoldMessage} from '../lib/subjects/source-scope.ts';
import {assertJobKnowledgeScope,ownedExcerpt} from '../lib/knowledge/service.ts';
import {leaseJobs,readJob} from '../lib/ai-jobs/lease.ts';
import {enqueue,queueDaily,recoverInitialPlans} from '../lib/ai-jobs/queue.ts';
import {beginDailyCron,finishDailyCron,reconcileDailyCron} from '../lib/ai-jobs/daily-journal.ts';
import {applyResult} from '../lib/ai-jobs/result.ts';
import {sha256Hex} from '../lib/hash.ts';
import {signValue} from '../lib/household.ts';
import {consumeOpenAi} from '../build/openai-queue.ts';

const runtime = globalThis.sourceScopeFixture = {env:{},headers:new Headers()};
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.sourceScopeFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.sourceScopeFixture.headers',context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const subjects = await import('../app/api/subjects/route.ts');
const notebook = await import('../app/api/subjects/[id]/route.ts');
const requests = await import('../app/api/requests/route.ts');
const dailyPlan = await import('../app/api/subjects/[id]/daily-plan/route.ts');
hooks.deregister();

const now = new Date('2026-03-28T23:00:00Z');
const yesterday = '2026-03-28T22:00:00.000Z';
const profileSecret = 'synthetic-profile-secret-that-is-long-enough';
const client = {id:'source-scope-fixture',learnerIds:[learner],scopes:['jobs:plan'],
  purposes:['initial','daily','request'],triggers:['scheduled','on_demand','deferred']};
const config = {runner:{name:'source-scope-fixture',version:'1',model:'synthetic'},kinds:['plan'],
  capabilities:['lesson-v3','roadmap-v2','adaptive-plan','notebook-intent-v2','goal-assignment-v1'],max:1};
const cohort = JSON.stringify({fromDay:'2026-01-01',learnerIds:[learner]});
const args = id => ({params:Promise.resolve({id})});
const englishPermission = 'Use external sources too, not only my notebook documents.';
const germanPermission = 'Nutze auch externe Quellen, nicht nur meine Dokumente.';
const vietnamesePermission = 'Bạn có thể tham khảo thêm nguồn bên ngoài, không chỉ tài liệu của sổ.';
const assessmentOnly = 'Write a report and assess only the accuracy of its conclusions.';
const simpleNotebookOnly = 'Keep it simple, use only my notebook documents.';
const exerciseOnly = 'For the first exercise only, use my notebook documents.';
const rolloutCases = [
  'Please do not use only my notebook documents. Other sources are welcome.',
  'Đừng chỉ dùng tài liệu của sổ. Có thể thêm nguồn ngoài.',
  'Nur für den Einstieg meine Dokumente nutzen. Ergänze sie mit externen Quellen.',
];

async function asProfile(id) {
  runtime.headers = new Headers({cookie:'lh_profile='+await signValue(profileSecret,id)});
}

async function setup(t,{through,goal=false}={}) {
  const db = memoryDb({through});
  t.after(()=>db.sqlite.close());
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  seedHistorical(db);
  Object.assign(runtime.env,{DB:db,APP_ENV:'local',ENVIRONMENT:'local',HOUSEHOLD_GATE:'passphrase',
    PROFILE_COOKIE_SECRET:profileSecret,HOUSEHOLD_LEGACY_PROFILE_IDS:learner+','+otherLearner,
    GOAL_ASSIGNMENT_WRITER:goal ? cohort : undefined,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-no-provider'});
  await asProfile(learner);
  return db;
}

function request(path,method='GET',body) {
  return new Request('http://localhost'+path,{method,headers:{origin:'http://localhost','content-type':'application/json'},
    ...(body===undefined ? {} : {body:JSON.stringify(body)})});
}

async function ok(response,status) {
  assert.equal(response.status,status,await response.clone().text());
  return response.json();
}

function leaseFor(db,jobId,supported=true) {
  return leaseJobs(db,client,{...config,jobId,capabilities:[...config.capabilities,...(supported ? [sourceScopeCapability] : [])]},'local',now);
}

const rowFor = (db,id) => db.sqlite.prepare('SELECT * FROM subjects WHERE id=?').get(id);
const jobForRequest = (db,id) => db.sqlite.prepare('SELECT job_id,metadata FROM learner_requests WHERE id=?').get(id);
const historical = db => db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(lesson);

function seedOwned(db,id,count,scope='full') {
  db.sqlite.exec(`INSERT OR IGNORE INTO knowledge_versions(seq,id,status,created_by,reason,created_at)
    VALUES(1,'synthetic-v1','active','fixture','source scope test','2026-03-20')`);
  for (let index=0; index<count; index++) {
    const source = 'scope-source-'+index;
    db.sqlite.prepare(`INSERT INTO knowledge_sources(id,url,title,publisher,source_type,read_scope,retrieved_at,
      published_at,language,added_seq,created_by) VALUES(?,?,?,'Fixture','official_doc',?,
      '2026-03-20T08:00:00Z','2026-03-19','de',1,'fixture')`)
      .run(source,'https://fixture.example.test/'+index,'Owned evidence '+index,scope);
    db.sqlite.prepare("INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq) VALUES(?,?,'Fixture note',?,1)")
      .run('note-'+index,source,'Bản ghi thử cho bài đọc. '.repeat(40));
    db.sqlite.prepare('INSERT INTO knowledge_links(note_id,subject_id,added_seq) VALUES(?,?,1)').run('note-'+index,id);
  }
}

test('multilingual detection prompts only for material restrictions',()=>{
  for (const text of ['Summarize only my two documents.','Summarize only my 2 documents.',
    'Summarize only these two documents.','Fasse nur meine zwei Dokumente zusammen.',
    'Chỉ tóm tắt hai tài liệu của tôi.','Tóm tắt chỉ hai tài liệu của tôi.',
    'Use the report. Nothing else.', 'Only use the sources in this notebook.',
    'Use solely the notes attached to this notebook.', 'Nur meine Dokumente verwenden.',
    'Chỉ dùng tài liệu đã gắn với sổ này.',
    simpleNotebookOnly, 'Use only my notebook documents, keep it simple.',
    'Erkläre es einfach, nutze nur meine Dokumente.',
    'Giải thích ngắn gọn, chỉ dùng tài liệu của sổ.',
    'Do not use external sources, use only my notebook documents.',
    'Verwende keine externen Quellen, nutze nur meine Dokumente.',
    'Verwende externe Quellen nicht, nutze nur meine Dokumente.',
    'Không dùng tài liệu bên ngoài. Chỉ dùng tài liệu của sổ.'])
    assert.equal(detectNotebookOnly(text),true,text);
  for (const text of ['Practise writing a report.','Only practise arithmetic using invented examples.','',
    englishPermission,germanPermission,vietnamesePermission,
    ...rolloutCases,
    assessmentOnly,
    'Write only about the methodology in my two documents.',
    'Discuss only the accuracy of the report.',
    'Read only books.', 'Only read the report.', 'Nur Bücher lesen.', 'Chỉ đọc sách.',
    'Only for the first week use my documents.',
    exerciseOnly,
    'For the first exercise, use only my notebook documents.',
    'Use only my notebook documents, for the first exercise.',
    'In chapter one, use only my notebook documents.',
    'Keep it simple, write in short sentences.',
    'Keep it simple, use my notebook documents.',
    'Keep it simple, for the first exercise, use only my notebook documents.',
    'Keep it simple, use only my notebook documents, other sources are welcome.',
    'Für die erste Aufgabe, nutze nur meine Dokumente.',
    'Ở bài đầu tiên, chỉ dùng tài liệu của sổ.',
    'Use only my notebook documents for the first lesson.',
    'For the introduction, use only my notebook documents.',
    'Chỉ tuần đầu dùng tài liệu của sổ.',
    'Nur die Titelseite meiner Dokumente zusammenfassen.',
    'Discuss the phrase “Use only my notebook documents”.',
    'Do not only learn grammar, use only my notebook documents.',
    'Use not just my notebook documents.', 'Don’t just use my notebook documents.',
    'Verwende nicht ausschließlich meine Dokumente.', 'Không giới hạn trong tài liệu của sổ.',
    'Use only my notebook documents. External sources are allowed.',
    'Nutze nur meine Dokumente. Externe Quellen sind erlaubt.',
    'Chỉ dùng tài liệu của sổ. Tài liệu bên ngoài được phép dùng.',
    'Use only my notebook documents. Other sources are welcome.',
    'Chỉ dùng tài liệu của sổ. Có thể thêm nguồn ngoài.',
    'Nutze nur meine Dokumente. Ergänze sie mit externen Quellen.',
    'Use only my notebook documents. Please do not use only my notebook documents.',
    'Do not use external sources. Use external sources too, not only my notebook documents.'])
    assert.equal(detectNotebookOnly(text),false,text);
});

async function completeClassifiedOpening(db, jobId) {
  const [lease] = await leaseFor(db,jobId,false);
  assert.equal(lease?.jobId,jobId);
  const job = await readJob(db,jobId);
  assert.equal(job.assignment_protocol,0);
  const context = JSON.parse(job.context_snapshot);
  assert.equal(context.subjects[0].sourceScope,undefined);
  const body = openingResult({...context,goalAssignment:{openedSources:[]}},true);
  delete body.goalAssignment;
  body.subjects[0].notebookSetup = {template:'skill',goal:'Mục tiêu thử',level:'',curriculum:'',instructions:'',
    framework:{key:'milestones'},intent:{purpose:'knowledge',targetLanguage:null}};
  const applied = await applyResult(db,client,jobId,lease.leaseToken,body,false,now);
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.equal((await readJob(db,jobId)).status,'succeeded');
  assert.equal(rowFor(db,job.subject_id).status,'active');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS count FROM learning_lessons WHERE origin_job_id=?').get(jobId).count,1);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS count FROM knowledge_gaps WHERE subject_id=? AND question=?')
    .get(job.subject_id,sourceHoldMessage).count,0);
}

test('supplemental goals open through the legacy writer while explicit scope wins',async t=>{
  const db = await setup(t);
  for (const [goal,sourceScope,expected] of [
    [englishPermission,undefined,'supplemental'],
    [germanPermission,undefined,'supplemental'],
    [vietnamesePermission,undefined,'supplemental'],
    ...rolloutCases.map(goal=>[goal,undefined,'supplemental']),
    [assessmentOnly,undefined,'supplemental'],
    [exerciseOnly,undefined,'supplemental'],
    [exerciseOnly,'notebook','notebook'],
    [englishPermission,'notebook','notebook'],
    ['Use only my notebook documents.','supplemental','supplemental'],
  ]) {
    const {subject:created} = await ok(await subjects.POST(request('/api/subjects','POST',
      {title:'Sổ thử '+crypto.randomUUID(),goal,sourceScope})),201);
    assert.equal(created.sourceScope,expected);
    const job = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND purpose='initial'").get(created.id);
    if (expected==='supplemental') {
      await completeClassifiedOpening(db,job.id);
    } else {
      assert.deepEqual(await leaseFor(db,job.id,false),[]);
      assert.equal((await readJob(db,job.id)).error,null);
    }
  }
});

for (const goal of [false,true]) test(`opening entry holds without an owned source and can resume (${goal?'goal':'classified'})`,async t=>{
  const db = await setup(t,{goal});
  const result = await ok(await subjects.POST(request('/api/subjects','POST',
    {title:'Bibliothek Test',goal:simpleNotebookOnly})),201);
  const id = result.subject.id;
  assert.equal(result.subject.sourceScope,'notebook');
  const job = db.sqlite.prepare("SELECT * FROM ai_jobs WHERE subject_id=? AND purpose='initial'").get(id);
  assert.equal(job.assignment_protocol,Number(goal));
  assert.deepEqual(await leaseFor(db,job.id,false),[]);
  assert.equal((await readJob(db,job.id)).lease_count,0);
  assert.deepEqual(await leaseFor(db,job.id),[]);
  const held = await readJob(db,job.id);
  assert.equal(held.openai_calls,0);
  assert.equal(held.status,'cancelled');
  assert.equal(held.error,sourceHoldMessage);
  assert.equal(rowFor(db,id).status,'setup');
  assert.equal(db.sqlite.prepare('SELECT question FROM knowledge_gaps WHERE subject_id=?').get(id).question,sourceHoldMessage);
  const view = await ok(await notebook.GET(request('/api/subjects/'+id+'?view=book'),args(id)),200);
  assert.equal(view.book.sourceHold,sourceHoldMessage);

  const revised = await ok(await notebook.PATCH(request('/api/subjects/'+id,'PATCH',
    {revision:result.subject.revision,goal:'A rewritten goal'}),args(id)),200);
  assert.equal(revised.subject.sourceScope,'notebook');
  seedOwned(db,id,2);
  await recoverInitialPlans(db,runtime.env,now);
  const [lease] = await leaseFor(db,job.id);
  assert.equal(lease.jobId,job.id);
  const context = JSON.parse((await readJob(db,job.id)).context_snapshot);
  assert.equal(context.subjects[0].sourceScope,'notebook');
  assert.deepEqual(context.ownedSourceIds,['scope-source-0','scope-source-1']);
  assert.deepEqual(context.knowledge.notes.map(note=>note.sourceId),context.ownedSourceIds);
  assert.ok(Buffer.byteLength(JSON.stringify(context.knowledge))<=4096);
  if (goal) {
    const body = openingResult(context,true);
    body.goalAssignment.scenario.sourceIds = [];
    const noCitation = await applyResult(db,client,job.id,lease.leaseToken,body,false,now);
    assert.ok(noCitation.errors.some(error=>error.code==='notebook_sources'),JSON.stringify(noCitation));
    body.goalAssignment.scenario.sourceIds = context.ownedSourceIds;
    const saved = await applyResult(db,client,job.id,lease.leaseToken,body,false,now);
    assert.equal(saved.status,200,JSON.stringify(saved));
    const replay = await applyResult(db,client,job.id,lease.leaseToken,body,false,now);
    assert.equal(replay.replayed,true);
    const {payload} = db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE origin_job_id=?').get(job.id);
    assert.deepEqual(JSON.parse(payload).sources.map(({title,publishedAt,readScope})=>({title,publishedAt,readScope})),[
      {title:'Owned evidence 0',publishedAt:'2026-03-19',readScope:'full'},
      {title:'Owned evidence 1',publishedAt:'2026-03-19',readScope:'full'},
    ]);
  }
});

test('0054 normalizes a pre-existing legacy scope before old-runner access and preserves delivered work',async t=>{
  const db = await setup(t,{through:'0052'});
  db.sqlite.prepare(`UPDATE subjects SET legacy_track='Deutsch',opening_brief='Fasse nur meine zwei Dokumente zusammen.',
    goal='Rewritten',instructions='' WHERE id=?`).run(subject);
  const previous = historical(db);
  const pending = await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject},now);
  db.sqlite.exec(readFileSync(new URL('../drizzle/0054_source_scope.sql',import.meta.url),'utf8')+readFileSync(new URL('../drizzle/0056_reviewed_public_sources.sql',import.meta.url),'utf8')+readFileSync(new URL('../drizzle/0057_knowledge_weekly.sql',import.meta.url),'utf8')+readFileSync(new URL('../drizzle/0094_public_reference_rotation.sql',import.meta.url),'utf8'));
  assert.equal(rowFor(db,subject).source_scope,null);
  assert.equal(rowFor(db,subject).source_scope_review_pending,1);
  seedLibrarySource(db,subject);
  assert.deepEqual(await leaseFor(db,pending.id,false),[]);
  assert.equal(rowFor(db,subject).source_scope,'notebook');
  assert.equal((await readJob(db,pending.id)).lease_count,0);
  const [lease] = await leaseFor(db,pending.id);
  assert.ok(lease);
  const before = await readJob(db,pending.id);
  await assertJobKnowledgeScope(db,before);
  await asProfile(otherLearner);
  const edit = request('/api/subjects/'+subject,'PATCH',{revision:rowFor(db,subject).revision,sourceScope:'supplemental'});
  assert.equal((await notebook.PATCH(edit,args(subject))).status,404);
  await asProfile(learner);
  const updated = await ok(await notebook.PATCH(request('/api/subjects/'+subject,'PATCH',
    {revision:rowFor(db,subject).revision,sourceScope:'supplemental'}),args(subject)),200);
  assert.equal(updated.subject.sourceScope,'supplemental');
  await assert.rejects(assertJobKnowledgeScope(db,before),{status:409});
  assert.deepEqual(historical(db),previous);
});

for (const [name,brief,goal] of [
  ['conflicting fields',germanPermission,'Nutze nur meine Dokumente.'],
  ['English permission',rolloutCases[0],'Read a report'],
  ['Vietnamese permission',rolloutCases[1],'Tóm tắt nội dung'],
  ['German introduction',rolloutCases[2],'Einführung'],
  ['incidental restriction',assessmentOnly,'Read a report'],
  ['exercise qualifier',exerciseOnly,'Read a report'],
]) test('0054 delivers the pending supplemental opening: '+name,async t=>{
  const db = await setup(t,{through:'0052'});
  const id = 'sub_pre_migration_opening';
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at,setup_protocol,
    opening_title,opening_brief,goal,instructions) VALUES(?,?,'Bibliothek','skill','setup',?,?,?,2,'Bibliothek',?,?,?)`)
    .run(id,learner,learner,yesterday,yesterday,brief,goal,'');
  const pending = await enqueue(db,{}, {kind:'plan',purpose:'initial',learnerId:learner,subjectId:id,openingNotebook:true},now);
  assert.ok(pending);
  db.sqlite.exec(readFileSync(new URL('../drizzle/0054_source_scope.sql',import.meta.url),'utf8')+readFileSync(new URL('../drizzle/0056_reviewed_public_sources.sql',import.meta.url),'utf8')+readFileSync(new URL('../drizzle/0057_knowledge_weekly.sql',import.meta.url),'utf8')+readFileSync(new URL('../drizzle/0094_public_reference_rotation.sql',import.meta.url),'utf8'));
  assert.equal(rowFor(db,id).source_scope_review_pending,1);
  await completeClassifiedOpening(db,pending.id);
  assert.equal(rowFor(db,id).source_scope_review_pending,0);
  assert.equal(rowFor(db,id).source_scope,null);
  assert.equal(rowFor(db,id).opening_brief,brief);
});

test('per-request override, inheritance and expiry are independent of notebook authority',async t=>{
  const db = await setup(t);
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook',legacy_track=NULL WHERE id=?").run(subject);
  for (const [mode,extra,scope] of [
    ['learn',{},'notebook'],['practice',{},'notebook'],['personal',{note:'Tóm tắt chỉ hai tài liệu của tôi.'},'notebook'],
    ['personal',{note:'Tóm tắt chỉ hai tài liệu của tôi.',sourceScope:'supplemental'},'supplemental'],
  ]) {
    const data = {subjectId:subject,mode,clientRequestId:crypto.randomUUID(),...extra};
    db.setSqlClock(undefined);
    const {request:created} = await ok(await requests.POST(request('/api/requests','POST',data)),201);
    db.setSqlClock(now);
    const row = jobForRequest(db,created.id);
    const [lease] = await leaseFor(db,row.job_id);
    if (scope==='notebook') {
      assert.equal(lease,undefined);
      const {request:declined} = await ok(await requests.GET(request('/api/requests?id='+created.id)),200);
      assert.equal(declined.status,'declined');
      assert.equal(declined.responseNote,sourceHoldMessage);
    } else {
      assert.ok(lease);
      assert.equal(JSON.parse((await readJob(db,lease.jobId)).context_snapshot).subjects[0].sourceScope,undefined);
    }
    db.setSqlClock(undefined);
    const {request:replay} = await ok(await requests.POST(request('/api/requests','POST',data)),201);
    assert.equal(replay.id,created.id);
  }
  const {request:note} = await ok(await requests.POST(request('/api/requests','POST',
    {subjectId:subject,kind:'note',text:'Chỉ tóm tắt tài liệu của tôi.'})),201);
  db.sqlite.prepare("UPDATE learner_requests SET status='expired',active_until='2026-03-01' WHERE id=?").run(note.id);
  assert.equal(rowFor(db,subject).source_scope,'notebook');
  const standalone = await requests.POST(request('/api/requests','POST',
    {kind:'explore',text:'Chỉ tóm tắt tài liệu của tôi.'}));
  assert.equal(standalone.status,400);
});

test('permission in an actual request leaves the default open and inherits an explicit strict notebook',async t=>{
  const db = await setup(t);
  db.sqlite.prepare("UPDATE subjects SET legacy_track=NULL WHERE id=?").run(subject);
  seedOwned(db,subject,1);
  for (const [defaultScope,sourceScope,expected] of [
    [null,undefined,'supplemental'],
    ['notebook',undefined,'notebook'],
    ['notebook','supplemental','supplemental'],
  ]) {
    db.sqlite.prepare('UPDATE subjects SET source_scope=? WHERE id=?').run(defaultScope,subject);
    db.setSqlClock(undefined);
    const {request:created} = await ok(await requests.POST(request('/api/requests','POST',
      {subjectId:subject,mode:'personal',clientRequestId:crypto.randomUUID(),note:rolloutCases[0],sourceScope})),201);
    db.setSqlClock(now);
    const row = jobForRequest(db,created.id);
    assert.equal(JSON.parse(row.metadata).sourceScope,sourceScope);
    const [lease] = await leaseFor(db,row.job_id,expected==='notebook');
    assert.equal(lease?.jobId,row.job_id);
    const context = JSON.parse((await readJob(db,lease.jobId)).context_snapshot);
    assert.equal(context.subjects[0].sourceScope,expected==='notebook' ? 'notebook' : undefined);
    if (expected==='notebook') {
      assert.deepEqual(context.ownedSourceIds,['scope-source-0']);
      assert.deepEqual(context.knowledge.notes.map(note=>note.sourceId),context.ownedSourceIds);
    }
  }
});

test('saved adaptive request replays its pre-W1 identity and note without changing the saved record',async t=>{
  const db = await setup(t);
  const input = {subjectId:subject,mode:'personal',clientRequestId:crypto.randomUUID(),note:'Chỉ tóm tắt tài liệu của tôi.'};
  const id = 'req_'+(await sha256Hex(learner+':'+input.clientRequestId)).slice(0,20);
  db.sqlite.prepare(`INSERT INTO learner_requests(id,learner_id,subject_id,kind,text,urgency,created_by,status,created_at,metadata)
    VALUES(?,?,?,'extra_practice',?,'now',?,'done',?,?)`).run(id,learner,subject,input.note,learner,yesterday,
    JSON.stringify({mode:input.mode,clientRequestId:input.clientRequestId}));
  const saved = jobForRequest(db,id);
  const data = await ok(await requests.POST(request('/api/requests','POST',input)),201);
  assert.equal(data.request.id,id);
  assert.equal(data.request.status,'done');
  assert.deepEqual(jobForRequest(db,id),saved);
});

test('scheduled and manual daily record a source hold without a provider call or delivery',async t=>{
  const db = await setup(t);
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook',legacy_track=NULL WHERE id=?").run(subject);
  db.sqlite.prepare("UPDATE learning_lessons SET assigned_date='2026-03-28',completed_at=? WHERE id=?").run(yesterday,lesson);
  db.sqlite.prepare("UPDATE ai_jobs SET learning_day='2026-03-28' WHERE id=(SELECT origin_job_id FROM learning_lessons WHERE id=?)").run(lesson);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-scope-submission',?,?,'whole-lesson','prior-scope','fixture','graded',?)`).run(learner,lesson,yesterday);
  const previous = historical(db);
  await beginDailyCron(db,{},now);
  const {plan} = await ok(await dailyPlan.POST(request('/api/subjects/'+subject+'/daily-plan','POST'),args(subject)),200);
  assert.deepEqual(await queueDaily(db,{},now),{subjects:0,failed:0});
  let calls = 0;
  let ack = 0;
  await consumeOpenAi({messages:[{body:{jobId:plan.id},ack:()=>ack++,retry:()=>assert.fail('unexpected retry')}]},
    runtime.env,()=> 'Synthetic',async()=>{calls++; throw Error('A source hold must precede the provider.');});
  assert.equal(ack,1);
  assert.equal(calls,0);
  assert.equal((await readJob(db,plan.id)).status,'cancelled');
  await finishDailyCron(db,now,false);
  await reconcileDailyCron(db,now);
  const journal = db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs').get();
  assert.equal(journal.status,'verified');
  assert.deepEqual(JSON.parse(journal.outcome).subjects,[{subjectId:subject,status:'no_action'}]);
  assert.deepEqual(historical(db),previous);
});

test('seven sources are a hold, six bounded sources all stay present, and topic-only links revoke authority',async t=>{
  const db = await setup(t);
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook',legacy_track='Deutsch',topic_key='fixture' WHERE id=?").run(subject);
  seedOwned(db,subject,7);
  const job = await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject},now);
  assert.deepEqual(await leaseFor(db,job.id),[]);
  assert.match((await readJob(db,job.id)).error,/6 nguồn/);
  db.sqlite.prepare("DELETE FROM knowledge_links WHERE note_id='note-6'").run();
  const owned = await ownedExcerpt(db,subject,learner,'terms that do not match');
  assert.equal(owned.excerpt.notes.length,6);
  assert.ok(Buffer.byteLength(JSON.stringify(owned.excerpt))<=4096);
  assert.equal((await ownedExcerpt(db,subject,otherLearner,'')).status,'missing');
  const next = await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject,dailyRunId:'scope-next'},now);
  const [lease] = await leaseFor(db,next.id);
  assert.ok(lease);
  const frozen = await readJob(db,next.id);
  await assertJobKnowledgeScope(db,frozen);
  db.sqlite.exec("UPDATE knowledge_links SET subject_id=NULL,topic_key='fixture' WHERE note_id='note-0'");
  await assert.rejects(assertJobKnowledgeScope(db,frozen),{status:409});
});

test('a clinical reading notebook with abstract-only material holds and preserves the published scope',async t=>{
  const db = await setup(t,{goal:true});
  const {subject:clinical} = await ok(await subjects.POST(request('/api/subjects','POST',
    {title:'Sổ đọc nguồn thử',goal:'Đọc các tài liệu của sổ',template:'reading',sensitivity:'clinical',sourceScope:'notebook'})),201);
  seedOwned(db,clinical.id,1,'abstract');
  const job = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND purpose='initial'").get(clinical.id);
  assert.deepEqual(await leaseFor(db,job.id),[]);
  const held = await readJob(db,job.id);
  assert.equal(held.openai_calls,0);
  assert.match(held.error,/toàn văn hoặc một phần/);
  assert.equal(db.sqlite.prepare("SELECT read_scope FROM knowledge_sources WHERE id='scope-source-0'").get().read_scope,'abstract');
});

for (const existing of [false,true]) test(`stale source hold rechecks the same request after activation (previous version ${existing?'set':'null'})`,async t=>{
  const db = await setup(t);
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  if (existing) db.sqlite.exec(`INSERT INTO knowledge_versions(seq,id,status,created_by,reason,created_at)
    VALUES(2,'empty','active','fixture','empty','t')`);
  db.setSqlClock(undefined);
  const {request:created} = await ok(await requests.POST(request('/api/requests','POST',
    {subjectId:subject,mode:'personal',clientRequestId:crypto.randomUUID(),note:'Đọc tài liệu của sổ.'})),201);
  db.setSqlClock(now);
  const {job_id:id} = jobForRequest(db,created.id);
  const batch = db.batch;
  let raced = false;
  t.mock.method(db,'batch',statements=>{
    if (!raced && statements[0]?.sql.includes('UPDATE ai_jobs SET status=\'cancelled\',error=?,outcome=?')) {
      raced = true;
      db.sqlite.exec("UPDATE knowledge_versions SET status='superseded' WHERE status='active'");
      seedOwned(db,subject,1);
    }
    return batch(statements);
  });
  const [lease] = await leaseFor(db,id);
  assert.equal(raced,true);
  assert.equal(lease.jobId,id);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM knowledge_gaps WHERE subject_id=?").get(subject).n,0);
  assert.equal(db.sqlite.prepare("SELECT status FROM learner_requests WHERE id=?").get(created.id).status,'in_job');
  const current = await readJob(db,id);
  assert.equal(current.lease_count,1);
  assert.deepEqual(JSON.parse(current.context_snapshot).ownedSourceIds,['scope-source-0']);
});

test('notebook API does not expose protected Profile to the shared picker or delegated guardian; stale goal saves are rejected',async t=>{
  const db=await setup(t);
  const marker='PRIVATE_CANONICAL_OWNER_ONLY';
  db.sqlite.prepare(`UPDATE subjects SET profile_text=?,profile_private_layout=1 WHERE id=?`)
    .run('Mục tiêu học:\nGoal\n\nLưu ý riêng:\n'+marker,subject);
  const own=(path,method='GET',body)=>new Request('http://localhost'+path,{method,headers:{
    origin:'http://localhost','content-type':'application/json','X-LH-Profile':learner,
  },...(body===undefined?{}:{body:JSON.stringify(body)})});
  const personalPicker=await ok(await notebook.GET(own('/api/subjects/'+subject+'?view=book'),args(subject)),200);
  assert.doesNotMatch(JSON.stringify(personalPicker),new RegExp(marker));
  const selfPatch=await notebook.PATCH(own('/api/subjects/'+subject,'PATCH',{revision:rowFor(db,subject).revision,goal:'unsafe plain editor'}),args(subject));
  assert.equal(selfPatch.status,403);
  db.sqlite.prepare(`INSERT INTO guardians(learner_id,guardian_id,created_by,created_at) VALUES(?,?,?,?)`)
    .run(learner,otherLearner,otherLearner,now.toISOString());
  await asProfile(otherLearner);
  const delegated=await ok(await notebook.GET(request('/api/subjects/'+subject+'?view=book&learner='+learner),args(subject)),200);
  const shelf=await ok(await subjects.GET(request('/api/subjects?learner='+learner)),200);
  assert.doesNotMatch(JSON.stringify([delegated,shelf]),new RegExp(marker));
  const foreign=await notebook.PATCH(request('/api/subjects/'+subject+'?learner='+learner,'PATCH',
    {revision:rowFor(db,subject).revision,goal:'overwrite someone else’s profile'}),args(subject));
  assert.equal(foreign.status,403);
  assert.match(rowFor(db,subject).profile_text,new RegExp(marker));
  db.sqlite.prepare(`UPDATE subjects SET profile_text=NULL,profile_private_layout=0 WHERE id=?`).run(subject);
  const spoof=await notebook.PATCH(request('/api/subjects/'+subject+'?learner='+learner,'PATCH',
    {revision:rowFor(db,subject).revision,goal:'ordinary learning aim\n\n## ĐÁNH GIÁ GẦN ĐÂY:\nNOT OWNER ENTERED'}),args(subject));
  assert.equal(spoof.status,403);
  assert.equal(rowFor(db,subject).profile_text,null);

});
