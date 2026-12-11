import { solReceipt } from './fixtures/sol-receipt.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createBackup} from '../lib/backup-store.ts';
import {buildRestoreSql} from '../lib/backup-contract.mjs';
import {memoryDb} from './d1-adapter.mjs';
import {learner,otherLearner,subject,lesson as prior,seedHistorical,seedLibrarySource,openingResult} from './fixtures/unified-assignment.mjs';
import {enqueue,queueDaily,queuePreparedDaily,recoverFailedPreparedDaily} from '../lib/ai-jobs/queue.ts';
import {leaseJobs,readJob} from '../lib/ai-jobs/lease.ts';
import {beginDailyCron,finishDailyCron,reconcileDailyCron} from '../lib/ai-jobs/daily-journal.ts';
import {applyPreparedDaily,applyResult} from '../lib/ai-jobs/result.ts';
import {createRequest,parseRequest} from '../lib/requests/service.ts';
import {canonical} from '../lib/ai-jobs/context/common.ts';
import {speech} from '../build/openai-tts.ts';
import {OPENAI_REALTIME_VOICE_PREFIX} from '../lib/audio/openai-voices.ts';
import {consumeOpenAi,redispatchOpenAi} from '../build/openai-queue.ts';
import {systemPrompt} from '../lib/ai/job.mjs';
import {sha256Hex} from '../lib/hash.ts';

const now = new Date('2026-03-28T23:00:00Z'); // 00:00 Berlin
const before = new Date(now.getTime()-60_000);
const skill = 'sk_citationtest';
const step = 'step-citation';
const other = 'sub_other_source_only';
const client = {id:'citation-fixture',learnerIds:[learner],scopes:['jobs:plan'],
  purposes:['daily','request'],triggers:['scheduled','on_demand','deferred']};
const config = {runner:{name:'citation-fixture',version:'1',model:'synthetic'},kinds:['plan'],
  capabilities:['lesson-v3','roadmap-v2','adaptive-plan','source-scope-v1'],max:1};
const load = name => JSON.parse(readFileSync(new URL('../fixtures/lessons/'+name+'.json',import.meta.url)));
const canonicalSource = {title:'Termine in der Stadtbibliothek',url:'https://fixture.example.test/library',
  readScope:'full',retrievedAt:'2026-03-20T08:00:00.000Z',publishedAt:'2026-03-20'};
const invented = {title:'Invented report',url:'https://invented.example.test/never-opened',
  readScope:'full',retrievedAt:'2026-03-27T08:00:00.000Z',publishedAt:null};

function setup(t,{modern=false,knowledge=false,practice=false}={}) {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  db.setSqlClock(now);
  seedHistorical(db);
  db.sqlite.prepare(`UPDATE subjects SET title='Bibliothek',goal='höflich fragen',topic_key='library',
    ai_enabled=1,legacy_track=? WHERE id=?`).run(modern?null:'Deutsch',subject);
  db.sqlite.prepare("UPDATE ai_jobs SET learning_day='2026-03-28' WHERE id=(SELECT origin_job_id FROM learning_lessons WHERE id=?)").run(prior);
  db.sqlite.prepare("UPDATE learning_lessons SET assigned_date='2026-03-28',completed_at=? WHERE id=?").run(before.toISOString(),prior);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES('prior-citation',?,?,'whole-lesson','prior-citation','fixture','graded',?)`).run(learner,prior,before.toISOString());
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'storage-state','Höflich fragen','active','user','t','t')`).run(skill,subject,learner);
  if (modern) {
    const insertStep = db.sqlite.prepare(`INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,situation,skill_ids,requires,band,kind,status,origin,created_at,updated_at)
      VALUES(?,?,?,?,?,'Höflich fragen','Bücherei',?,'[]',1,'new',?,'migration','t','t')`);
    for (let index=0; index<5; index++) {
      insertStep.run(index===0?step:step+'-'+index,learner,subject,index+1,'Höflich fragen '+(index+1),
        JSON.stringify([skill]),index===0&&practice?'open':'planned');
    }
  }
  if (knowledge) {
    seedLibrarySource(db,subject);
    db.sqlite.exec("UPDATE knowledge_terms SET term='hoflich' WHERE note_id='fixture-library-note'");
  }
  return db;
}

function addForeignSource(db) {
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,topic_key,created_by,created_at,updated_at)
    VALUES(?,?,'Foreign notebook','skill','active','library',?,'t','t')`).run(other,otherLearner,otherLearner);
  db.sqlite.exec(`INSERT INTO knowledge_sources(id,url,title,publisher,source_type,read_scope,retrieved_at,language,added_seq,created_by)
    VALUES('foreign','https://foreign.example.test/page','Foreign notes','Fixture','official_doc','full','2026-03-20T08:00:00Z','de',1,'fixture');
    INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq) VALUES('foreign-note','foreign','Höflich','Foreign material',1);
    INSERT INTO knowledge_terms(note_id,term,weight) VALUES('foreign-note','hoflich',10);`);
  db.sqlite.prepare("INSERT INTO knowledge_links(note_id,subject_id,topic_key,added_seq) VALUES('foreign-note',?,'library',1)").run(other);
}

async function leaseFor(db,job,at=now) {
  const [lease] = await leaseJobs(db,client,{...config,jobId:job.id},'local',at);
  assert.equal(lease?.jobId,job.id);
  return {lease,context:JSON.parse((await readJob(db,job.id)).context_snapshot)};
}

function lesson(context,sources,{template='reading',kind='new'}={}) {
  const pkg = load(template==='reading'?'reading-d1':'deutsch-modalverb');
  return {...pkg,contract:'lesson-package/3',knowledge:[],reasonRefs:[],kind,sources,estMinutes:context.adaptive?.minutes??pkg.estMinutes,
    targetSkills:[skill],items:pkg.items.map(item => ({...item,skills:[skill],difficulty:Math.min(item.difficulty,context.adaptive?.difficulty?.max??3),
      ...(item.rubric&&{rubric:item.rubric.map(rule=>({...rule,...(rule.skill&&{skill})}))})})),
    ...(kind==='review'?{stages:[{stage:'independent',itemIds:pkg.items.map(item=>item.id)}]}:{})};
}

function result(context,primary=null) {
  return {contract:'plan-result/1',contextHash:context.contextHash,summary:'Kế hoạch giả lập',
    subjects:context.subjects.map(s=>({subjectId:s.subjectId,expectedRevision:s.revision,
      expectedOpenPrimaryLessonId:s.slot.openPrimaryLessonId,action:primary?'assign':'no_action',
      reason:'Bài thử',primaryLesson:primary,reviewSet:null,skillChanges:[],masteryProposals:[],requestsHandled:[],progressSummary:''})),
    explorations:[],usage:{model:'synthetic',inputTokens:0,outputTokens:0,ms:0}};
}

const apply = (db,lease,body,at=now) => applyResult(db,client,lease.jobId,lease.leaseToken,body,false,at);
const saved = (db,jobId) => db.sqlite.prepare('SELECT id,payload FROM learning_lessons WHERE origin_job_id=?').all(jobId);
const daily = db => enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject},now);

test('C1 legacy daily rejects an invented reading citation and records a validation failure', async t => {
  const db = setup(t);
  const {lease,context} = await leaseFor(db,await daily(db));
  assert.equal(context.knowledge,undefined);
  const applied = await apply(db,lease,result(context,lesson(context,[invented])));
  assert.equal(applied.status,422);
  assert.deepEqual(applied.errors.map(({code,path})=>({code,path})),[
    {code:'unverified_source',path:'/subjects/0/primaryLesson/sources/0'},
  ]);
  assert.deepEqual(saved(db,lease.jobId),[]);
  assert.equal((await readJob(db,lease.jobId)).error,'Kết quả chưa qua kiểm tra');
});

test('C2/C9 adaptive daily saves canonical metadata by exact title or exact external URL', async t => {
  const db = setup(t,{modern:true,knowledge:true});
  assert.deepEqual(await queueDaily(db,{},now),{subjects:1,failed:0});
  const job = await daily(db);
  const {lease,context} = await leaseFor(db,job);
  assert.equal(context.roadmapProtocol,2);
  assert.equal(context.adaptive.step.id,step);
  const note = context.knowledge.notes[0];
  const draft = lesson(context,[{...invented,title:note.title},{...invented,url:note.url}]);
  const applied = await apply(db,lease,result(context,draft));
  assert.equal(applied.status,200,JSON.stringify(applied));
  const rows = saved(db,job.id);
  assert.deepEqual(rows.map(row=>row.id),applied.outcome.subjects[0].lessonIds);
  assert.deepEqual(JSON.parse(rows[0].payload).sources,[canonicalSource]);
  assert.deepEqual(JSON.parse(rows[0].payload).items,draft.items);
  await queueDaily(db,{},now);
  assert.equal(saved(db,job.id).length,1);
});

test('C3 a foreign same-topic notebook does not grant citation authority', async t => {
  const db = setup(t,{modern:true,knowledge:true});
  addForeignSource(db);
  const {lease,context} = await leaseFor(db,await daily(db));
  assert.deepEqual(context.knowledge.notes.map(note=>note.title),[canonicalSource.title]);
  const applied = await apply(db,lease,result(context,lesson(context,[{
    ...invented,title:'Foreign notes',url:'https://foreign.example.test/page',
  }])));
  assert.equal(applied.status,422);
  assert.equal(applied.errors[0].code,'unverified_source');
  assert.deepEqual(saved(db,lease.jobId),[]);
});

test('C4 revocation between binding and atomic daily claim saves nothing', async t => {
  const db = setup(t,{modern:true,knowledge:true});
  const {lease,context} = await leaseFor(db,await daily(db));
  const batch = db.batch;
  let revoked = false;
  t.mock.method(db,'batch',statements => {
    if (!revoked && statements[0]?.sql.includes('UPDATE ai_jobs SET apply_token=')) {
      revoked = true;
      db.sqlite.exec("UPDATE knowledge_links SET removed_seq=1 WHERE note_id='fixture-library-note'");
    }
    return batch(statements);
  });
  await assert.rejects(apply(db,lease,result(context,lesson(context,[canonicalSource]))),{status:409});
  assert.equal(revoked,true);
  assert.deepEqual(saved(db,lease.jobId),[]);
});

for (const mode of ['learn','practice','personal','explore','personal with supplemental text in a strict notebook'])
  test('C5 request '+mode+' applies scoped source binding', async t => {
  const standalone = mode==='explore';
  const strict = mode==='personal with supplemental text in a strict notebook';
  const db = setup(t,{modern:true,knowledge:true,practice:mode==='practice'});
  if (strict) {
    db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
    addForeignSource(db);
  }
  db.setSqlClock(undefined);
  const request = await createRequest(db,{},learner,learner,parseRequest(standalone?
    {kind:'explore',text:'Höflich fragen',urgency:'now'}:
    {subjectId:subject,mode:strict?'personal':mode,clientRequestId:crypto.randomUUID(),
      ...(strict ? {note:'Use external sources too, not only my notebook documents.'} :
        mode==='personal' ? {note:'Tóm tắt chỉ hai tài liệu của tôi.'} : {})}),now);
  db.setSqlClock(now);
  const jobId = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(request.id).job_id;
  const {lease,context} = await leaseFor(db,{id:jobId});
  assert.equal(Boolean(context.knowledge),!standalone);
  if (strict) {
    assert.equal(context.subjects[0].sourceScope,'notebook');
    assert.deepEqual(context.ownedSourceIds,['fixture-library-source']);
  }
  const body = result(context);
  const kind = {learn:'new',practice:'review'}[mode] ?? 'exploration';
  const refs = standalone ? ['key:storage-state'] : [skill];
  const rejectedSource = strict ? {...invented,title:'Foreign notes',url:'https://foreign.example.test/page'} : invented;
  const requestLesson = lesson(context,[rejectedSource],{kind});
  requestLesson.targetSkills = refs;
  for (const item of requestLesson.items) {
    item.skills = refs;
    for (const rule of item.rubric??[]) if (rule.skill) rule.skill = refs[0];
  }
  body.explorations = [{requestId:request.id,action:'assign',subjectId:standalone?null:subject,lesson:requestLesson,reason:'Bài thử'}];
  const rejected = await apply(db,lease,body);
  assert.equal(rejected.status,422);
  assert.equal(rejected.errors[0].path,'/explorations/0/lesson/sources/0');
  assert.equal(rejected.errors[0].code,'unverified_source');
  requestLesson.sources = [{...invented,title:canonicalSource.title}];
  if (standalone) {
    assert.equal((await apply(db,lease,body)).status,422);
    assert.deepEqual(saved(db,jobId),[]);
  } else {
    const applied = await apply(db,lease,body);
    assert.equal(applied.status,200,JSON.stringify(applied));
    assert.deepEqual(JSON.parse(saved(db,jobId)[0].payload).sources,[canonicalSource]);
  }
});

test('C6 pre-change prepared result is revalidated at midnight and recovery queues one replacement', async t => {
  const db = setup(t,{modern:true});
  db.setSqlClock(before);
  const job = await queuePreparedDaily(db,{},learner,prior,before);
  const {lease,context} = await leaseFor(db,job,before);
  const valid = result(context,lesson(context,[],{template:'skill'}));
  const prepared = await apply(db,lease,valid,before);
  assert.deepEqual(prepared.outcome,{prepared:true},JSON.stringify(prepared));
  const old = result(context,lesson(context,[invented]));
  const hash = await sha256Hex(canonical(old));
  db.sqlite.prepare('UPDATE prepared_daily_plans SET result=?,result_hash=? WHERE job_id=?').run(JSON.stringify(old),hash,job.id);
  const readPrior = () => db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(prior);
  const historical = readPrior();
  db.setSqlClock(now);
  assert.deepEqual(await applyPreparedDaily(db,now),{failed:1});
  assert.deepEqual(JSON.parse((await readJob(db,job.id)).outcome),{reason:'prepared_invalid'});
  await recoverFailedPreparedDaily(db,{},now);
  await recoverFailedPreparedDaily(db,{},new Date(now.getTime()+300_000));
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE subject_id=? AND dedupe_key LIKE '%:r1'").get(subject).n,1);
  assert.deepEqual(saved(db,job.id),[]);
  assert.deepEqual(readPrior(),historical);
});

test('C8 skill content needs no citations and abstract-only cannot support a reading lesson', async t => {
  const db = setup(t,{modern:true,knowledge:true});
  db.sqlite.exec("UPDATE knowledge_sources SET read_scope='abstract'");
  const {lease,context} = await leaseFor(db,await daily(db));
  const rejected = await apply(db,lease,result(context,lesson(context,[canonicalSource])));
  assert.equal(rejected.status,422);
  assert.equal(rejected.errors[0].path,'/subjects/0/primaryLesson/sources');
  const supplemental = lesson(context,[],{template:'skill'});
  const applied = await apply(db,lease,result(context,supplemental));
  assert.equal(applied.status,200,JSON.stringify(applied));
  const delivered = JSON.parse(saved(db,lease.jobId)[0].payload);
  assert.deepEqual(delivered.sources,[]);
  assert.deepEqual(delivered.sheet,supplemental.sheet);
});

test('W1 a tighter scope invalidates a prepared default result and keeps the existing lesson', async t => {
  const db = setup(t,{modern:true});
  db.setSqlClock(before);
  const job = await queuePreparedDaily(db,{},learner,prior,before);
  const {lease,context} = await leaseFor(db,job,before);
  assert.equal(context.subjects[0].sourceScope,undefined);
  const body = result(context,lesson(context,[],{template:'skill'}));
  assert.deepEqual((await apply(db,lease,body,before)).outcome,{prepared:true});
  assert.equal((await apply(db,lease,body,before)).replayed,true);
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  const original = db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(prior);
  db.setSqlClock(now);
  await applyPreparedDaily(db,now);
  assert.deepEqual(saved(db,job.id),[]);
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(prior),original);
  await recoverFailedPreparedDaily(db,{},now);
  const replacement = db.sqlite.prepare("SELECT id FROM ai_jobs WHERE subject_id=? AND dedupe_key LIKE '%:r1'").get(subject);
  assert.ok(replacement);
  assert.deepEqual(await leaseJobs(db,client,{...config,jobId:replacement.id},'local',now),[]);
  assert.equal((await readJob(db,replacement.id)).error,'Sổ chưa có tài liệu để soạn bài');
});

test('W1 notebook scope requires cited material even in a skill lesson', async t => {
  const db = setup(t,{modern:true,knowledge:true});
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  const {lease,context} = await leaseFor(db,await daily(db));
  const body = result(context,lesson(context,[],{template:'skill'}));
  const invalid = await apply(db,lease,body);
  assert.equal(invalid.status,422);
  assert.equal(invalid.errors[0].code,'notebook_sources');
  body.subjects[0].primaryLesson.sources = [canonicalSource];
  const applied = await apply(db,lease,body);
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.equal((await apply(db,lease,body)).replayed,true);
});

function dailyWriterResult(context, refs) {
  const skill = context.subjects[0].skills[0].skillId;
  const body = openingResult({...context,goalAssignment:context.goalAssignment ?? {openedSources:[]}},true);
  const target = body.subjects[0];
  const emitted = target.primaryLesson;
  delete target.openingSteps;
  target.skillChanges = [];
  emitted.kind = 'new';
  emitted.targetSkills = [skill];
  for (const item of emitted.items) {
    item.skills = [skill];
    for (const criterion of item.rubric) criterion.skill = skill;
  }
  if (context.goalAssignment) {
    for (const step of body.goalAssignment.scenario.steps)
      for (const item of step.items) item.skill = skill;
  } else {
    delete body.goalAssignment;
    emitted.sources = refs.map(ref=>({ref}));
    emitted.estMinutes = 45;
    emitted.items = Array.from({length:15},(_,index)=>({
      ...emitted.items[index%emitted.items.length],id:'i'+(index+1),estMinutes:3,
      prompt:'Fall '+(index+1)+': '+emitted.items[index%emitted.items.length].prompt,
    }));
    emitted.stages.at(-1).itemIds = emitted.items.map(item=>item.id);
  }
  return body;
}

function sourceTransport(db, delivered, verify, choose = (_, notes) => notes.map(note=>note.citationRef)) {
  return async (url,init)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    const wire = JSON.parse(init.body);
    const prompt = JSON.parse(wire.input.split('<context>\n')[1].split('\n</context>')[0]);
    const schema = JSON.parse(wire.input.split('optional fields:\n')[1].split('\nDữ liệu')[0]);
    const frozen = JSON.parse((await readJob(db,prompt.jobId)).context_snapshot);
    assert.doesNotMatch(wire.input,/https:\/\/fixture\.example\.test/);
    const refs = [...new Set((prompt.knowledge?.notes ?? []).map(note=>note.citationRef).filter(Boolean))];
    verify?.(frozen,schema,refs);
    delivered.push(prompt.subjects[0].subjectId);
    const notes = prompt.knowledge?.notes ?? [];
    const selected = [...new Set(choose(frozen,notes).filter(Boolean))];
    return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',
      text:JSON.stringify(dailyWriterResult(frozen,selected))}]}]});
  };
}

async function workerDelivery(db,env,id,fetcher,queue=[]) {
  let ack = 0;
  let retries = 0;
  await consumeOpenAi({messages:[{body:{jobId:id},ack:()=>ack++,retry:()=>retries++}]},
    {DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-no-provider',...env,AI_QUEUE:{send:async body=>queue.push(body.jobId)}},
    systemPrompt,fetcher);
  assert.equal(ack,1);
  assert.equal(retries,0);
}

function addSource(db,id,index,{notes=1,title='Identical title',readScope='full'}={}) {
  const sourceId = 'extra-'+index;
  db.sqlite.prepare(`INSERT INTO knowledge_sources(id,url,title,publisher,source_type,read_scope,retrieved_at,published_at,language,added_seq,created_by)
    VALUES(?,?,?,'Fixture','official_doc',?,'2026-03-20T08:00:00Z',?,'de',1,'fixture')`)
    .run(sourceId,'https://fixture.example.test/extra-'+index,title,readScope,'2026-03-'+String(index+10));
  for (let j=0;j<notes;j++) {
    const noteId=sourceId+'-'+j;
    db.sqlite.prepare("INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq) VALUES(?,?,'Fixture note',?,1)")
      .run(noteId,sourceId,'Bản ghi thử cho bài đọc. '.repeat(45));
    db.sqlite.prepare('INSERT INTO knowledge_links(note_id,subject_id,added_seq) VALUES(?,?,1)').run(noteId,id);
    db.sqlite.prepare("INSERT INTO knowledge_terms(note_id,term,weight) VALUES(?,'library',?)").run(noteId,j+1);
  }
}

for (const count of [2,6,7]) test(`W1 full default Worker dispatch with ${count} owned sources and duplicate titles`, async t=>{
  const db = setup(t,{knowledge:true});
  t.mock.timers.enable({apis:['Date'],now});
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  db.sqlite.exec("UPDATE knowledge_sources SET title='Identical title'");
  for (let i=1;i<count;i++) addSource(db,subject,i,{notes:count>=6 ? 9 : 1,readScope:i===1?'partial':'full'});
  await queueDaily(db,{},now);
  const job = await daily(db);
  const delivered=[];
  const fetcher=sourceTransport(db,delivered,(frozen,schema,refs)=>{
    assert.equal(frozen.knowledge.notes.length,count);
    assert.ok(Buffer.byteLength(JSON.stringify(frozen.knowledge))<=4096);
    assert.equal(refs.length,count);
    assert.equal(new Set(refs).size,count);
    const citations=schema.properties.subjects.items.properties.primaryLesson.anyOf[0].properties.sources;
    assert.equal(citations.minItems,1);
    assert.deepEqual(new Set(citations.items.properties.ref.enum),new Set(refs));
    assert.equal(citations.items.properties.url,undefined);
  });
  const start = process.cpuUsage();
  const calls = {direct:0,batches:0,batchStatements:0};
  const {prepare,batch} = db;
  t.mock.method(db,'prepare',sql=>{
    const statement = prepare(sql);
    for (const method of ['first','all','run']) {
      const execute = statement[method];
      statement[method] = (...args)=>{ calls.direct++; return execute(...args); };
    }
    return statement;
  });
  t.mock.method(db,'batch',statements=>{
    calls.batches++;
    calls.batchStatements+=statements.length;
    return batch(statements);
  });
  await workerDelivery(db,{},job.id,fetcher);
  const cpu = process.cpuUsage(start);
  assert.ok(calls.direct+calls.batches<50,JSON.stringify(calls));
  t.diagnostic(`full dispatch ${count} sources: ${calls.direct} direct D1 calls, ${calls.batches} batches (${calls.batchStatements} statements), ${((cpu.user+cpu.system)/1000).toFixed(2)} ms local process CPU`);
  await workerDelivery(db,{},job.id,fetcher);
  const current = await readJob(db,job.id);
  if (count===7) {
    assert.equal(current.status,'cancelled');
    assert.match(current.error,/6 nguồn/);
    assert.deepEqual(delivered,[]);
    assert.deepEqual(saved(db,job.id),[]);
  } else {
    assert.equal(current.status,'succeeded',current.error);
    assert.deepEqual(delivered,[subject]);
    const rows = saved(db,job.id);
    assert.equal(rows.length,1);
    const sources = JSON.parse(rows[0].payload).sources;
    assert.equal(sources.length,count);
    assert.equal(new Set(sources.map(source=>source.url)).size,count);
    assert.ok(sources.every(source=>source.title==='Identical title'));
    assert.deepEqual(sources.find(source=>source.url.endsWith('extra-1')),{
      title:'Identical title',url:'https://fixture.example.test/extra-1',readScope:'partial',
      retrievedAt:'2026-03-20T08:00:00.000Z',publishedAt:'2026-03-11',
    });
  }
});

for (const goal of [false,true]) for (const present of [false,true]) {
  test(`W1 old scheduled group matches individual scheduled receipts (${goal?'Goal':'v1'}, owned source ${present?'present':'absent'})`,async t=>{
    t.mock.timers.enable({apis:['Date'],now});
    const second = 'sub_05400000000000000044';
    const excluded = 'sub_05400000000000000045';
    const env = goal ? {GOAL_ASSIGNMENT_WRITER:JSON.stringify({fromDay:'2026-03-01',learnerIds:[learner]})} : {};
    async function run(split) {
      const db = setup(t,{knowledge:present});
      db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
      const add = db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,
        created_by,created_at,updated_at) VALUES(?,?,?,'skill','active','Fälle vergleichen',?,?,?,'t','t')`);
      add.run(second,learner,'Zweiter Testband','AI',1,learner);
      add.run(excluded,learner,'Ausgeschlossener Testband','Bột',0,learner);
      db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
        VALUES('sk_secondaryScope',?,?,'scope-second','Vergleichen','active','user','t','t')`).run(second,learner);
      const historical = db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(prior);
      await beginDailyCron(db,env,now);
      const delivered = [];
      const queue = [];
      const fetcher = sourceTransport(db,delivered);
      if (split) {
        const parent = await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner},now);
        await workerDelivery(db,env,parent.id,fetcher,queue);
        await workerDelivery(db,env,parent.id,fetcher,queue);
        const root = await readJob(db,parent.id);
        assert.equal(root.status,'cancelled');
        assert.equal(root.error,null);
        assert.deepEqual(new Set(JSON.parse(root.outcome).subjectIds),new Set([subject,second]));
        assert.equal(queue.length,2);
        // Re-running the actual scheduler before the children are processed
        // does not admit a second identity for either slot.
        assert.deepEqual(await queueDaily(db,env,now),{subjects:0,failed:0});
      } else {
        for (const id of [subject,second])
          assert.deepEqual(await queueDaily(db,env,now,[id]),{subjects:1,failed:0});
        queue.push(...db.sqlite.prepare("SELECT id FROM ai_jobs WHERE status='queued' ORDER BY subject_id").all().map(row=>row.id));
      }
      for (const id of queue) {
        await workerDelivery(db,env,id,fetcher);
        await workerDelivery(db,env,id,fetcher);
      }
      await finishDailyCron(db,now,false);
      await reconcileDailyCron(db,now);
      assert.deepEqual(db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(prior),historical);
      const journal = db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs').get();
      assert.equal(journal.status,'verified');
      assert.deepEqual(JSON.parse(journal.outcome).subjects.map(({subjectId,status})=>({subjectId,status})),[
        {subjectId:subject,status:present?'assigned':'no_action'},
        {subjectId:second,status:'assigned'},
        {subjectId:excluded,status:'unchanged'},
      ]);
      const receipts = db.sqlite.prepare(`SELECT j.subject_id,j.assignment_protocol,j.language_plan,j.status,j.error,l.payload
        FROM ai_jobs j LEFT JOIN learning_lessons l ON l.origin_job_id=j.id WHERE j.subject_id IS NOT NULL AND j.learning_day=?
        ORDER BY j.subject_id`).all('2026-03-29');
      assert.equal(receipts.length,2);
      assert.ok(receipts.every(row=>row.assignment_protocol===Number(goal)));
      assert.equal(receipts[0].status,present?'succeeded':'cancelled');
      assert.equal(receipts[1].status,'succeeded',receipts[1].error);
      assert.deepEqual(delivered.sort(),(present?[subject,second]:[second]).sort());
      const gaps = db.sqlite.prepare('SELECT subject_id,question FROM knowledge_gaps ORDER BY subject_id').all();
      assert.equal(gaps.length,present?0:1);
      if (!present) assert.equal(gaps[0].subject_id,subject);
      return {receipts,gaps};
    }
    assert.deepEqual(await run(true),await run(false));
  });
}

test('W1 Workerd D1 splits a scheduled group and dispatches a six-source lesson', async t=>{
  const {Miniflare} = await import('miniflare');
  const at = new Date();
  const local = setup(t,{knowledge:true});
  local.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  for (let i=1;i<6;i++) addSource(local,subject,i,{notes:9});
  const snapshot = await createBackup(local,learner,at);
  const mf = new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'synthetic-w1'},compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat']});
  t.after(()=>mf.dispose());
  const db = await mf.getD1Database('DB');
  const definitions = local.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await db.batch(definitions.map(row=>db.prepare(row.sql)));
  await db.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo','owner@example.test','learner','active',1)")
    .bind(learner).run();
  await db.batch(buildRestoreSql(snapshot).split('\n').filter(Boolean).map(sql=>db.prepare(sql)));
  await db.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").bind(subject).run();
  const parent = await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner},at);
  const started = performance.now();
  const delivered=[];
  const queue=[];
  const fetcher=sourceTransport(db,delivered,(frozen,schema,refs)=>{
    assert.equal(frozen.knowledge.notes.length,6);
    assert.equal(refs.length,6);
    assert.ok(Buffer.byteLength(JSON.stringify(frozen.knowledge))<=4096);
  });
  await workerDelivery(db,{},parent.id,fetcher,queue);
  assert.equal(queue.length,1);
  await workerDelivery(db,{},queue[0],fetcher);
  const elapsed = performance.now()-started;
  await workerDelivery(db,{},queue[0],fetcher);
  const current=await readJob(db,queue[0]);
  assert.equal(current.status,'succeeded',current.error);
  assert.deepEqual(delivered,[subject]);
  const stored = await db.prepare("SELECT json_array_length(payload,'$.sources') count FROM learning_lessons WHERE origin_job_id=?")
    .bind(queue[0]).first();
  assert.equal(stored.count,6);
  t.diagnostic(`Workerd D1 group split plus full six-source dispatch: ${elapsed.toFixed(1)} ms wall clock with fake provider`);

  await db.prepare("UPDATE subjects SET source_scope='supplemental' WHERE id=?").bind(subject).run();
  const audioJob = await enqueue(db,{}, {kind:'plan',purpose:'request',subjectId:subject,learnerId:learner},at);
  const leaseHash='fixture-workerd-lease-hash';
  await db.prepare(`UPDATE ai_jobs SET status='leased',lease_token_sha256=?,lease_expires_at='2099-01-01',
    context_snapshot='{"contract":"plan-context/1","speechSourceVersion":1}' WHERE id=?`).bind(leaseHash,audioJob.id).run();
  let speechTransportCalls = 0;
  const line = {speaker:'a',text:'Guten Tag'};
  const reservation = () => speech({lang:'de-DE',rate:1,lines:[line]},line,OPENAI_REALTIME_VOICE_PREFIX+'marin','synthetic',
    async()=>{speechTransportCalls++;return new Response(null,{status:503});},AbortSignal.timeout(1000),
    {path:'/fixture',variant:'f'},db,audioJob.id,12,leaseHash);
  await assert.rejects(reservation(),error=>error.diagnostic?.code==='realtime_speech_failed');
  assert.equal(speechTransportCalls,1);
  await db.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").bind(subject).run();
  await assert.rejects(reservation(),error=>error.diagnostic?.code==='speech_job_limit');
  assert.equal(speechTransportCalls,1);
  const counted = await db.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').bind(audioJob.id).first();
  assert.equal(counted.speech_calls,1);
  assert.equal((await db.prepare('SELECT sum(openai_calls) n FROM ai_speech_calls').first()).n,1);
});

function sameUrlVersions(db) {
  addSource(db,subject,1);
  db.sqlite.exec(`UPDATE knowledge_versions SET status='superseded' WHERE seq=1;
    INSERT INTO knowledge_versions(seq,id,status,parent_seq,created_by,reason,created_at)
      VALUES(2,'fixture-newer-edition','active',1,'fixture','Two visible editions','t');
    UPDATE knowledge_sources SET read_scope='abstract',version_label='Abstract edition'
      WHERE id='fixture-library-source';`);
  db.sqlite.prepare(`UPDATE knowledge_sources SET added_seq=2,url=?,title=?,version_label='Full edition'
    WHERE id='extra-1'`).run(canonicalSource.url,canonicalSource.title);
  db.sqlite.exec("UPDATE knowledge_notes SET added_seq=2 WHERE source_id='extra-1'; UPDATE knowledge_links SET added_seq=2 WHERE note_id='extra-1-0';");
}

for (const scopes of [['abstract'],['abstract','full']]) {
  test(`W1 default Worker saves the selected same-URL editions (${scopes.join(', ')}) and replays once`,async t=>{
    const db = setup(t,{knowledge:true});
    t.mock.timers.enable({apis:['Date'],now});
    db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
    sameUrlVersions(db);
    await queueDaily(db,{},now);
    const job=await daily(db);
    const delivered=[];
    const provider=sourceTransport(db,delivered,(frozen,schema,refs)=>{
      assert.equal(frozen.knowledge.versionSeq,2);
      assert.equal(frozen.knowledge.notes.length,2);
      assert.equal(new Set(frozen.knowledge.notes.map(note=>note.url)).size,1);
      assert.equal(new Set(frozen.knowledge.notes.map(note=>note.title)).size,1);
      assert.equal(refs.length,2);
      assert.equal(schema.properties.subjects.items.properties.primarySourceIds,undefined);
    },(_frozen,notes)=>{
      assert.ok(notes.every(note=>!('url' in note) && !('sourceId' in note)));
      return scopes.map(scope=>notes.find(note=>note.read_scope===scope).citationRef);
    });
    await workerDelivery(db,{},job.id,provider);
    const first = await readJob(db,job.id);
    assert.equal(first.status,'succeeded',first.error);
    await workerDelivery(db,{},job.id,provider);
    assert.equal((await readJob(db,job.id)).result_hash,first.result_hash);
    assert.deepEqual(delivered,[subject]);
    const rows = saved(db,job.id);
    assert.equal(rows.length,1);
    const choices = {abstract:{...canonicalSource,readScope:'abstract'},full:{...canonicalSource,publishedAt:'2026-03-11'}};
    assert.deepEqual(JSON.parse(rows[0].payload).sources,scopes.map(scope=>choices[scope]));
  });
}

test('W1 ambiguous legacy citation fails closed and an exact abstract ID cannot satisfy reading',async t=>{
  const db = setup(t,{knowledge:true});
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  sameUrlVersions(db);
  const {lease,context} = await leaseFor(db,await daily(db));
  const body = result(context,lesson(context,[{...canonicalSource,readScope:'abstract'}]));
  const ambiguous = await apply(db,lease,body);
  assert.equal(ambiguous.status,422);
  assert.equal(ambiguous.errors[0].path,'/subjects/0/primaryLesson/sources/0');
  body.subjects[0].primarySourceIds=['fixture-library-source'];
  const abstractOnly = await apply(db,lease,body);
  assert.equal(abstractOnly.status,422);
  assert.equal(abstractOnly.errors[0].path,'/subjects/0/primaryLesson/sources');
  assert.deepEqual(saved(db,lease.jobId),[]);
});

test('W1 grouped daily counts the parent at cap two and reconciles only actual child deliveries',async t=>{
  const db = setup(t,{knowledge:true});
  t.mock.timers.enable({apis:['Date'],now});
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  const second = 'sub_05400000000000000046';
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ thứ hai','skill','active','So sánh','AI',1,?,'t','t')`).run(second,learner,learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES('sk_secondaryCap',?,?,'scope-second','Vergleichen','active','user','t','t')`).run(second,learner);
  const env = {AI_JOBS_DAILY_CAP:'2'};
  await beginDailyCron(db,env,now);
  const parent = await enqueue(db,env,{kind:'plan',purpose:'daily',learnerId:learner},now);
  const queue=[];
  const jobCount = ()=>db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE learning_day='2026-03-29'").get().n;
  const journal = ()=>db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs').get();
  const reconcile = async()=>{
    await reconcileDailyCron(db,now);
    return JSON.parse(journal().outcome).subjects.map(({subjectId,status})=>({subjectId,status}));
  };
  const delivered=[];
  const fetcher=sourceTransport(db,delivered);
  await workerDelivery(db,env,parent.id,fetcher,queue);
  await workerDelivery(db,env,parent.id,fetcher,queue);
  assert.equal(jobCount(),2);
  assert.equal((await readJob(db,parent.id)).status,'queued');
  assert.equal(queue.length,1);
  assert.deepEqual(JSON.parse((await readJob(db,parent.id)).outcome),{
    reason:'scheduled_group_capacity',pendingSubjectIds:[second],
  });
  await finishDailyCron(db,now,false);
  assert.deepEqual(await reconcile(),[{subjectId:subject,status:'missing'},{subjectId:second,status:'missing'}]);
  assert.equal(journal().status,'pending');

  const first = queue.shift();
  await workerDelivery(db,env,first,fetcher,queue);
  await workerDelivery(db,env,parent.id,fetcher,queue);
  assert.equal(jobCount(),2);
  assert.deepEqual(queue,[]);
  assert.deepEqual(await reconcile(),[{subjectId:subject,status:'assigned'},{subjectId:second,status:'missing'}]);
  assert.equal(journal().status,'pending');
  assert.equal((await readJob(db,parent.id)).status,'queued');

  // Any later admission still counts the parent, including after cancellation.
  const available = {AI_JOBS_DAILY_CAP:'3'};
  await workerDelivery(db,available,parent.id,fetcher,queue);
  await workerDelivery(db,available,parent.id,fetcher,queue);
  assert.equal(jobCount(),3);
  assert.equal(queue.length,1);
  await workerDelivery(db,available,queue[0],fetcher);
  assert.deepEqual(await reconcile(),[{subjectId:subject,status:'assigned'},{subjectId:second,status:'assigned'}]);
  assert.equal(journal().status,'verified');
  assert.deepEqual(delivered,[subject,second]);
});

test('W1 result replay is bound to the exact selected edition identity',async t=>{
  const db = setup(t,{knowledge:true});
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  sameUrlVersions(db);
  const {lease,context} = await leaseFor(db,await daily(db));
  const body = result(context,lesson(context,[{...canonicalSource,readScope:'abstract'}],{template:'skill'}));
  body.subjects[0].primarySourceIds=['fixture-library-source'];
  const first = await apply(db,lease,body);
  assert.equal(first.status,200,JSON.stringify(first));
  assert.deepEqual(await apply(db,lease,body),{...first,replayed:true});
  body.subjects[0].primarySourceIds=['extra-1'];
  await assert.rejects(apply(db,lease,body),{status:409});
  assert.equal(JSON.parse(saved(db,lease.jobId)[0].payload).sources[0].readScope,'abstract');
});

for (const goal of [false,true]) for (const exhausted of [false,true]) {
  test(`W1 group follows ${goal?'Goal':'default'} failed-child policy (${exhausted?'retry spent':'retry available'})`,async t=>{
    const db = setup(t,{knowledge:true});
    t.mock.timers.enable({apis:['Date'],now});
    db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
    const second = 'sub_05400000000000000047';
    db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,created_by,created_at,updated_at)
      VALUES(?,?,'Sổ thay thế thử','skill','active','So sánh','AI',1,?,'t','t')`).run(second,learner,learner);
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES('sk_secondaryRetry',?,?,'scope-second','Vergleichen','active','user','t','t')`).run(second,learner);
    const env = goal ? {GOAL_ASSIGNMENT_WRITER:JSON.stringify({fromDay:'2026-03-01',learnerIds:[learner]})} : {};
    const scopeJobs = () => db.sqlite.prepare("SELECT id,status,dedupe_key,assignment_protocol FROM ai_jobs WHERE subject_id=? AND learning_day='2026-03-29' ORDER BY rowid").all(subject);
    await beginDailyCron(db,env,now);
    await queueDaily(db,env,now,[subject]);
    const [original] = scopeJobs();
    db.sqlite.prepare("UPDATE ai_jobs SET status='failed' WHERE id=?").run(original.id);
    if (exhausted) {
      await queueDaily(db,env,now,[subject]);
      const [,retry] = scopeJobs();
      assert.equal(retry.dedupe_key,original.dedupe_key+':r1');
      db.sqlite.prepare("UPDATE ai_jobs SET status='failed' WHERE id=?").run(retry.id);
    }
    const parent = await enqueue(db,env,{kind:'plan',purpose:'daily',learnerId:learner},now);
    const delivered=[];
    const queue=[];
    const provider=sourceTransport(db,delivered);
    if (!exhausted) {
      await workerDelivery(db,{...env,AI_JOBS_DAILY_CAP:'2'},parent.id,provider,queue);
      const waiting = await readJob(db,parent.id);
      assert.equal(waiting.status,'queued');
      assert.deepEqual(new Set(JSON.parse(waiting.outcome).pendingSubjectIds),new Set([subject,second]));
      assert.deepEqual(queue,[]);
      assert.equal(scopeJobs().length,1);
    }
    await workerDelivery(db,env,parent.id,provider,queue);
    await workerDelivery(db,env,parent.id,provider,queue);
    assert.equal((await readJob(db,parent.id)).status,'cancelled');
    const [failed,retry] = scopeJobs();
    assert.equal(scopeJobs().length,2);
    assert.equal(failed.status,'failed');
    assert.equal(retry.dedupe_key,original.dedupe_key+':r1');
    assert.equal(retry.assignment_protocol,Number(goal));
    assert.equal(retry.status,exhausted?'failed':'queued');
    assert.equal(queue.includes(retry.id),!exhausted);
    assert.equal(queue.length,exhausted?1:2);
    assert.deepEqual(await queueDaily(db,env,now),{subjects:0,failed:0});
    for (const id of queue) await workerDelivery(db,env,id,provider);
    await finishDailyCron(db,now,false);
    await reconcileDailyCron(db,now);
    const journal = db.sqlite.prepare('SELECT status,outcome FROM daily_cron_runs').get();
    assert.equal(journal.status,exhausted?'pending':'verified');
    const [receipt] = JSON.parse(journal.outcome).subjects;
    assert.equal(receipt.subjectId,subject);
    assert.equal(receipt.status,exhausted?'missing':'assigned');
    assert.deepEqual(saved(db,original.id),[]);
  });
}

for (const recovers of [false,true]) test(`W1 cap one stops automatic redispatch and ${recovers?'resumes when capacity fits':'expires at the cutoff'}`,async t=>{
  const db = setup(t,{knowledge:true});
  t.mock.timers.enable({apis:['Date'],now});
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  const sent=[];
  const env = {DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic',AI_JOBS_DAILY_CAP:'1',
    AI_QUEUE:{send:async ({jobId})=>sent.push(jobId)}};
  await beginDailyCron(db,env,now);
  const parent = await enqueue(db,env,{kind:'plan',purpose:'daily',learnerId:learner},now);
  await workerDelivery(db,env,parent.id,()=>assert.fail('capacity cannot call the provider'));
  await workerDelivery(db,env,parent.id,()=>assert.fail('duplicate delivery cannot call the provider'));
  const waiting = await readJob(db,parent.id);
  assert.equal(waiting.status,'queued');
  assert.deepEqual(JSON.parse(waiting.outcome),{reason:'scheduled_group_capacity',pendingSubjectIds:[subject]});
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_jobs WHERE learning_day='2026-03-29'").get().n,1);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM knowledge_gaps').get().n,0);
  await finishDailyCron(db,now,false);
  await reconcileDailyCron(db,now);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'pending');
  const next = new Date(now.getTime()+5*60000);
  await redispatchOpenAi(env,next);
  assert.deepEqual(sent,[]);
  assert.deepEqual(await leaseJobs(db,client,{...config,jobId:parent.id},'local',next,env),[]);
  assert.deepEqual(JSON.parse((await readJob(db,parent.id)).outcome),JSON.parse(waiting.outcome));
  if (!recovers) {
    await redispatchOpenAi(env,new Date(waiting.expires_at));
    const expired = await readJob(db,parent.id);
    assert.equal(expired.status,'expired');
    assert.equal(expired.outcome,waiting.outcome);
    assert.deepEqual(sent,[]);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM knowledge_gaps').get().n,0);
    return;
  }
  const resumed = {...env,AI_JOBS_DAILY_CAP:'2'};
  await redispatchOpenAi(resumed,next);
  assert.deepEqual(sent,[parent.id]);
  t.mock.timers.setTime(next.getTime());
  db.setSqlClock(next);
  const queue=[];
  await workerDelivery(db,resumed,parent.id,()=>assert.fail('group just routes'),queue);
  assert.equal(queue.length,1);
  assert.equal((await readJob(db,parent.id)).status,'cancelled');
  await workerDelivery(db,resumed,queue[0],sourceTransport(db,[]));
  await reconcileDailyCron(db,next);
  assert.equal(db.sqlite.prepare('SELECT status FROM daily_cron_runs').get().status,'verified');
});
