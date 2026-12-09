import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {memoryDb} from './d1-adapter.mjs';
import {learner,otherLearner,subject,lesson as prior,seedHistorical,seedLibrarySource} from './fixtures/unified-assignment.mjs';
import {enqueue,queueDaily,queuePreparedDaily,recoverFailedPreparedDaily} from '../lib/ai-jobs/queue.ts';
import {leaseJobs,readJob} from '../lib/ai-jobs/lease.ts';
import {applyPreparedDaily,applyResult} from '../lib/ai-jobs/result.ts';
import {createRequest,parseRequest} from '../lib/requests/service.ts';
import {canonical} from '../lib/ai-jobs/context/common.ts';
import {sha256Hex} from '../lib/hash.ts';

const now = new Date('2026-03-28T23:00:00Z'); // 00:00 Berlin
const before = new Date(now.getTime()-60_000);
const skill = 'sk_citationtest';
const step = 'step-citation';
const other = 'sub_other_source_only';
const client = {id:'citation-fixture',learnerIds:[learner],scopes:['jobs:plan'],
  purposes:['daily','request'],triggers:['scheduled','on_demand','deferred']};
const config = {runner:{name:'citation-fixture',version:'1',model:'synthetic'},kinds:['plan'],
  capabilities:['lesson-v3','roadmap-v2','adaptive-plan'],max:1};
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

for (const mode of ['learn','practice','personal','explore']) test('C5 request '+mode+' applies scoped source binding', async t => {
  const standalone = mode==='explore';
  const db = setup(t,{modern:true,knowledge:true,practice:mode==='practice'});
  db.setSqlClock(undefined);
  const request = await createRequest(db,{},learner,learner,parseRequest(standalone?
    {kind:'explore',text:'Höflich fragen',urgency:'now'}:
    {subjectId:subject,mode,clientRequestId:crypto.randomUUID(),...(mode==='personal'&&{note:'Tóm tắt chỉ hai tài liệu của tôi.'})}),now);
  db.setSqlClock(now);
  const jobId = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(request.id).job_id;
  const {lease,context} = await leaseFor(db,{id:jobId});
  assert.equal(Boolean(context.knowledge),!standalone);
  const body = result(context);
  const kind = {learn:'new',practice:'review',personal:'exploration',explore:'exploration'}[mode];
  const refs = standalone ? ['key:storage-state'] : [skill];
  const requestLesson = lesson(context,[invented],{kind});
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
