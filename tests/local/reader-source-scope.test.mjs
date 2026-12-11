import { solReceipt } from '../fixtures/sol-receipt.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {memoryDb} from '../d1-adapter.mjs';
import {queueSubmission} from '../legacy-assessment-job.mjs';
import {day,learner,otherLearner,subject,now,seedHistorical,seedDomainSource} from '../fixtures/unified-assignment.mjs';
import {insertLessonV2} from '../../lib/lesson-v2/store.ts';
import {saveDraft,completeLesson} from '../../lib/lesson-v2/actions.ts';
import {submitLesson} from '../../lib/evidence/submit.ts';
import {createDispute} from '../../lib/disputes/service.ts';
import {enqueue,queuePreparedDaily} from '../../lib/ai-jobs/queue.ts';
import {leaseJobs,readJob} from '../../lib/ai-jobs/lease.ts';
import {applyPreparedDaily,applyResult} from '../../lib/ai-jobs/result.ts';
import {contextExcerpt} from '../../lib/knowledge/service.ts';
import {sha256Hex} from '../../lib/hash.ts';
import {consumeOpenAi} from '../../build/openai-queue.ts';

const runtime={};
globalThis.readerScopeFixture=runtime;
const hooks=registerHooks({
  resolve(specifier,context,next) {
    if(specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.readerScopeFixture',context);
    if(specifier==='next/headers') return next('data:text/javascript,export const headers=()=>new Headers()',context);
    try {return next(specifier,context);}
    catch(error) {
      if(error.code==='ERR_MODULE_NOT_FOUND'&&/^\.\.?\//.test(specifier)&&!/\.[a-z]+$/i.test(specifier)) return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const automation=await import('../../app/api/automation/v2/[...path]/route.ts');
hooks.deregister();

const secret='a'.repeat(40);
const client={id:'scope-fixture',accessClientId:'local-synthetic',keySha256:await sha256Hex(secret),learnerIds:[learner],
  scopes:['jobs:plan','jobs:assess'],purposes:['daily','submission','recheck'],triggers:['scheduled','on_demand','deferred']};
const config={runner:{name:'scope-fixture',version:'1',model:'synthetic'},capabilities:['lesson-v3','roadmap-v2','adaptive-plan','language-plan-v1'],max:1};
const base=JSON.parse(readFileSync(new URL('../../fixtures/contracts/lesson-v2/deutsch-modalverb.json',import.meta.url)));
const other='sub_05400000000000000009';

async function setup(t, initialScope=subject, template='skill') {
  const db=memoryDb();
  t.after(()=>db.sqlite.close());
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  seedHistorical(db);
  db.sqlite.prepare("UPDATE subjects SET title='Deutsch Test',topic_key='grammar',ai_enabled=1 WHERE id=?").run(subject);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(learner);
  db.sqlite.prepare("INSERT INTO subjects(id,learner_id,title,template,status,goal,topic_key,created_by,created_at,updated_at) VALUES(?,?,'Private notebook','skill','active','Synthetisch','grammar',?,'t','t')").run(other,otherLearner,otherLearner);
  seedDomainSource(db,initialScope);
  db.sqlite.exec(`UPDATE knowledge_links SET topic_key='grammar' WHERE note_id='fixture-domain-note';
    UPDATE knowledge_notes SET body='NOTE_SCOPED' WHERE id='fixture-domain-note';
    INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq) VALUES('fixture-public-note','fixture-domain-source','Deutsch','NOTE_GLOBAL',1);
    INSERT INTO knowledge_links(note_id,topic_key,added_seq) VALUES('fixture-public-note','grammar',1);
    INSERT INTO knowledge_terms(note_id,term,weight) VALUES('fixture-domain-note','deutsch',10),('fixture-public-note','deutsch',1);`);
  const skill='sk_scopeFixture';
  db.sqlite.prepare("INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at) VALUES(?,?,?,'infinitiv','Infinitiv','active','user','t','t')").run(skill,subject,learner);
  const pkg=structuredClone(template==='reading'?readingPackage:base);
  pkg.kind='exploration';
  pkg.targetSkills=[skill];
  for(const item of pkg.items) {
    item.skills=[skill];
    for(const criterion of item.rubric??[]) if(criterion.skill) criterion.skill=skill;
  }
  const lesson=await insertLessonV2(db,{learnerId:learner,subjectId:subject,day,lesson:pkg,now});
  const itemId=template==='reading'?'i1':'i3';
  const answer=template==='reading'?'Git lưu mã, D1 lưu bài làm.':'Paul mag Bücher.';
  await saveDraft(db,learner,lesson,{revision:0,answers:{[itemId]:{answer}}},now);
  const submission=await submitLesson(db,learner,lesson,{clientSubmissionId:crypto.randomUUID(),draftRevision:1,
    stage:template==='reading'?'analyze':'guided',itemIds:[itemId]},now);
  const job=await queueSubmission(db,{},learner,submission.id,now);
  Object.assign(runtime,{DB:db,APP_ENV:'local',ENVIRONMENT:'local',AUTOMATION_CLIENTS:JSON.stringify([client])});
  return {db,job,lesson,frozenItem:pkg.items.find(item=>item.id===itemId),answer};
}
const notes=context=>context.knowledge?.notes.map(note=>note.body)??[];
const jobRoute=(lease,action,body)=>automation[body?'POST':'GET'](new Request('http://localhost/api/automation/v2/jobs/'+lease.jobId+'/'+action,{
  method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
  headers:{Authorization:'Bearer lhk_'+client.id+'_'+secret,'X-Lease-Token':lease.leaseToken,'Content-Type':'application/json'},
}),{params:Promise.resolve({path:['jobs',lease.jobId,action]})});
const contextRoute=lease=>jobRoute(lease,'context');
async function leaseFor(db,job,kinds=['assess']) {
  const [lease]=await leaseJobs(db,client,{...config,kinds,jobId:job.id},'local',now);
  assert.equal(lease.jobId,job.id);
  return lease;
}
function result(context, recheck=false) {
  return {contract:'assess-result/1',contextHash:context.contextHash,summary:'Kết quả giả lập',
    grades:recheck?[]:context.attempts.map(a=>({attemptId:a.attemptId,result:'correct',score:1,
      rubricScores:a.rubric.map(rule=>({criterion:rule.criterion,points:rule.points,max:rule.points})),
      feedback:'Nhận xét giả lập.',correction:a.solution,errors:[],checkItem:null})),
    diagnosis:[],masteryProposals:[],errorPatternUpdates:[],reviewProposals:[],
    recheckDecision:recheck?{decision:'upheld',explanation:'Điểm thử giữ nguyên.'}:null,
    usage:{model:'synthetic',inputTokens:0,outputTokens:0,ms:0}};
}
function revoke(db) {
  db.sqlite.prepare("UPDATE knowledge_links SET removed_seq=1 WHERE note_id='fixture-domain-note'").run();
}

for(const destination of ['owned','foreign']) test(`fresh grading uses the frozen item without source notes (${destination})`,async t=>{
  const {db,job,frozenItem,answer}=await setup(t,destination==='owned'?subject:other);
  const lease=await leaseFor(db,job);
  const response=await contextRoute(lease);
  assert.equal(response.status,200,await response.clone().text());
  const context=await response.json();
  assert.equal(context.knowledge,undefined);
  assert.deepEqual(context.attempts.map(({prompt,rubric,solution,answer})=>({prompt,rubric,solution,answer})),
    [{prompt:frozenItem.prompt,rubric:frozenItem.rubric,solution:frozenItem.solution,answer}]);
  assert.equal((await applyResult(db,client,job.id,lease.leaseToken,result(context),false,now)).status,200);
});

test('direct plan context fails closed if a formerly owned link becomes foreign',async t=>{
  const {db}=await setup(t);
  const old=db.sqlite.prepare("SELECT id,updated FROM learning_lessons WHERE slot='primary'").get();
  const yesterday=new Date(now.getTime()-86400000);
  db.sqlite.prepare("UPDATE learning_lessons SET assigned_date=? WHERE id=?").run(yesterday.toISOString().slice(0,10),old.id);
  await completeLesson(db,learner,old.id,true,old.updated,yesterday);
  const target=await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject},now);
  const lease=await leaseFor(db,target,['plan']);
  let response=await contextRoute(lease);
  assert.equal(response.status,200,await response.clone().text());
  assert.deepEqual(notes(await response.json()),['NOTE_SCOPED','NOTE_GLOBAL']);
  db.sqlite.prepare("UPDATE knowledge_links SET subject_id=? WHERE note_id='fixture-domain-note'").run(other);
  response=await contextRoute(lease);
  assert.equal(response.status,409);
  assert.doesNotMatch(await response.text(),/NOTE_SCOPED/);
});

for (const moment of ['valid','before model','before grade commit']) test(`built-in grading keeps frozen evidence after source changes (${moment})`,async t=>{
  const {db,job}=await setup(t);
  const env={DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-no-provider'};
  db.sqlite.prepare("INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at) VALUES(?,1,0,'synthetic','t')").run(subject);
  const prepare=db.prepare, batch=db.batch;
  let injected=false, calls=0;
  if(moment==='before model') t.mock.method(db,'prepare',sql=>{
    if(!injected && sql.includes('SET openai_calls=openai_calls+1')) {injected=true; revoke(db);}
    return prepare(sql);
  });
  if(moment==='before grade commit') t.mock.method(db,'batch',statements=>{
    if(!injected && statements[0]?.sql.includes('UPDATE ai_jobs SET apply_token=')) {injected=true; revoke(db);}
    return batch(statements);
  });
  await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>{}}]},env,()=> 'Synthetic grading',async (_url,request)=>{
    calls++;
    const frozen=JSON.parse((await readJob(db,job.id)).context_snapshot);
    assert.equal(frozen.knowledge,undefined);
    assert.doesNotMatch(request.body,/NOTE_GLOBAL|NOTE_SCOPED/);
    return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result(frozen))}]}]});
  });
  assert.equal(injected,moment!=='valid');
  assert.equal(calls,1);
  assert.equal((await readJob(db,job.id)).openai_calls,calls);
  const grade=db.sqlite.prepare('SELECT id FROM grades WHERE job_id=?').get(job.id);
  assert.ok(grade);
  assert.deepEqual(JSON.parse((await readJob(db,job.id)).outcome).gradeIds,[grade.id]);
});

test('a pre-change grading snapshot still blocks revoked context and results and preserves committed replay',async t=>{
  const {db,job}=await setup(t);
  const lease=await leaseFor(db,job);
  const preChange=JSON.parse((await readJob(db,job.id)).context_snapshot);
  preChange.knowledge=await contextExcerpt(db,{subjectId:subject,learnerId:learner,query:'Deutsch'});
  db.sqlite.prepare('UPDATE ai_jobs SET context_snapshot=? WHERE id=?').run(JSON.stringify(preChange),job.id);
  const authorized=await contextRoute(lease);
  assert.equal(authorized.status,200);
  const authorizedContext=await authorized.json();
  assert.deepEqual(notes(authorizedContext),['NOTE_SCOPED','NOTE_GLOBAL']);
  const body=result(authorizedContext);
  const grades=()=>db.sqlite.prepare('SELECT count(*) n FROM grades WHERE job_id=?').get(job.id).n;
  revoke(db);
  assert.equal((await contextRoute(lease)).status,409);
  await assert.rejects(applyResult(db,client,job.id,lease.leaseToken,body,false,now),{status:409});
  assert.equal(grades(),0);
  assert.equal((await readJob(db,job.id)).outcome,null);
  db.sqlite.prepare("UPDATE knowledge_links SET removed_seq=NULL WHERE note_id='fixture-domain-note'").run();
  const saved=await applyResult(db,client,job.id,lease.leaseToken,body,false,now);
  assert.equal(saved.status,200);
  revoke(db);
  assert.deepEqual(await applyResult(db,client,job.id,lease.leaseToken,body,false,now),{...saved,replayed:true});
  assert.equal(grades(),1);
});

test('a skill recheck resolves after source revocation and preserves the original grade',async t=>{
  const {db,job}=await setup(t);
  const initial=await leaseFor(db,job);
  const frozen=await (await contextRoute(initial)).json();
  const saved=await applyResult(db,client,job.id,initial.leaseToken,result(frozen),false,now);
  assert.equal(saved.status,200,JSON.stringify(saved));
  const dispute=await createDispute(db,{},learner,learner,frozen.attempts[0].attemptId,
    {reason:'answer_correct',message:'Xin chấm lại bài thử.',recheck:true},now);
  assert.ok(dispute.jobId);
  const lease=await leaseFor(db,{id:dispute.jobId});
  const response=await contextRoute(lease);
  assert.equal(response.status,200);
  const recheckContext=await response.json();
  assert.equal(recheckContext.knowledge,undefined);
  assert.equal(recheckContext.attempts[0].prompt,frozen.attempts[0].prompt);
  const body=result(recheckContext,true);
  db.sqlite.exec(`INSERT INTO knowledge_changes(id,version_seq,action,target_id,reason,client_id,client_change_id,request_hash,created_at)
    VALUES('fixture-revoke',1,'deprecate','fixture-domain-source','Synthetic revocation','fixture','revoke-1','fixture','t')`);
  assert.equal((await applyResult(db,client,dispute.jobId,lease.leaseToken,body,false,now)).status,200);
  const current=db.sqlite.prepare('SELECT grade_id,status,resolved_by FROM disputes WHERE id=?').get(dispute.id);
  assert.deepEqual({...current},{grade_id:saved.outcome.gradeIds[0],status:'upheld',resolved_by:'ai'});
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM grades WHERE attempt_id=?').get(frozen.attempts[0].attemptId).n,1);
});

test('a learner-requested reading recheck uses the original item and preserves the grade when upheld',async t=>{
  const {db,job,lesson,frozenItem,answer}=await setup(t,subject,'reading');
  const submission=await leaseFor(db,job);
  const context=await (await contextRoute(submission)).json();
  assert.equal(context.lesson.template,'reading');
  assert.equal(context.knowledge,undefined);
  const saved=await applyResult(db,client,job.id,submission.leaseToken,result(context),false,now);
  assert.equal(saved.status,200,JSON.stringify(saved));
  const dispute=await createDispute(db,{},learner,learner,context.attempts[0].attemptId,
    {reason:'answer_correct',message:'Xin xem lại theo đề bài.',recheck:true},now);
  assert.equal(dispute.status,'rechecking');
  revoke(db);
  const recheck=await leaseFor(db,{id:dispute.jobId});
  const response=await contextRoute(recheck);
  assert.equal(response.status,200);
  const frozen=await response.json();
  assert.equal(frozen.knowledge,undefined);
  assert.equal(frozen.lesson.sections,undefined);
  assert.deepEqual(frozen.attempts.map(({prompt,rubric,solution,answer})=>({prompt,rubric,solution,answer})),
    [{prompt:frozenItem.prompt,rubric:frozenItem.rubric,solution:frozenItem.solution,answer}]);
  assert.equal((await applyResult(db,client,dispute.jobId,recheck.leaseToken,result(frozen,true),false,now)).status,200);
  const current=db.sqlite.prepare('SELECT current_grade_id,status FROM attempts WHERE lesson_id=?').get(lesson);
  assert.deepEqual({...current},{current_grade_id:saved.outcome.gradeIds[0],status:'graded'});
});

const readingPackage=JSON.parse(readFileSync(new URL('../../fixtures/lessons/reading-d1.json',import.meta.url)));
const readingMetadata=/reading-only-title|fixture\.example\.test\/reading-only/;
const yesterday=new Date(now.getTime()-86400000);
const fixtureSkill='sk_scopeFixture';

async function readingDaily(t,prepared=false) {
  const {db}=await setup(t);
  db.sqlite.prepare(`UPDATE subjects SET title='Lesekalender',goal='',learning_purpose='language',target_language='de-DE'
    WHERE id=?`).run(subject);
  const seedSource=db.sqlite.prepare(`INSERT INTO knowledge_sources(id,url,title,publisher,source_type,read_scope,retrieved_at,language,added_seq,created_by)
    VALUES(?,?,?,'Fixture','official_doc','full','2026-03-20T08:00:00Z','de',1,'fixture')`);
  for(const [id,term,linked] of [['reading-only','lesekalender',subject],['roadmap-only','wegweiser',subject],['foreign-only','auskunft',other]]) {
    seedSource.run(id,'https://fixture.example.test/'+id,id+'-title');
    db.sqlite.prepare('INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq) VALUES(?,?,?,?,1)').run(id+'-note',id,term,term);
    db.sqlite.prepare('INSERT INTO knowledge_terms(note_id,term,weight) VALUES(?,?,5)').run(id+'-note',term);
    db.sqlite.prepare("INSERT INTO knowledge_links(note_id,subject_id,topic_key,added_seq) VALUES(?,?,'grammar',1)").run(id+'-note',linked);
  }
  for(const [index,title] of ['Wegweiser','Auskunft'].entries()) {
    db.sqlite.prepare(`INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,situation,skill_ids,requires,band,kind,status,origin,created_at,updated_at)
      VALUES(?,?,?,?,?,'Situation','',?,'[]',1,'new','planned','migration','t','t')`).run('roadmap-'+index,learner,subject,index+1,title,JSON.stringify([fixtureSkill]));
  }
  const prior=db.sqlite.prepare("SELECT id FROM learning_lessons WHERE slot='primary'").get().id;
  db.sqlite.prepare("UPDATE ai_jobs SET learning_day='2026-03-28' WHERE id=(SELECT origin_job_id FROM learning_lessons WHERE id=?)").run(prior);
  db.sqlite.prepare("UPDATE learning_lessons SET assigned_date='2026-03-28',completed_at=? WHERE id=?").run(yesterday.toISOString(),prior);
  if(prepared) {
    t.mock.timers.setTime(yesterday.getTime()+8*3600000);
    db.setSqlClock(new Date());
    db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
      VALUES('reading-prior-sub',?,?,'whole-lesson','reading-prior','fixture','graded',?)`).run(learner,prior,yesterday.toISOString());
  }
  const job=prepared?await queuePreparedDaily(db,{},learner,prior,new Date()):
    await enqueue(db,{}, {kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject},now);
  assert.ok(job?.id);
  assert.deepEqual({...db.sqlite.prepare('SELECT language_plan,assignment_protocol FROM ai_jobs WHERE id=?').get(job.id)},
    {language_plan:1,assignment_protocol:0});
  const delivered=()=>db.sqlite.prepare('SELECT id,payload FROM learning_lessons WHERE origin_job_id=?').all(job.id);
  return {db,job,delivered};
}

function readingResult(context) {
  const items=readingPackage.items.map(item=>({...item,skills:[fixtureSkill],...(item.rubric&&{
    rubric:item.rubric.map(rule=>({...rule,skill:fixtureSkill})),
  })}));
  const lesson={...readingPackage,contract:'lesson-package/3',knowledge:[],kind:'new',sources:[],items,
    reasonRefs:[fixtureSkill],targetSkills:[fixtureSkill]};
  return {contract:'plan-result/1',contextHash:context.contextHash,summary:'Kế hoạch đọc thử',subjects:[],explorations:[],
    languagePlan:{protocol:1,subjectId:subject,expectedRevision:context.subjects[0].revision,
      assignments:[{type:'reader',skill:'read',sourceIds:['reading-only'],lesson}],reason:'Luyện đọc trước.'},
    usage:{model:'synthetic',inputTokens:0,outputTokens:0,ms:0}};
}
async function readFrozen(lease) {
  const response=await contextRoute(lease);
  assert.equal(response.status,200,await response.clone().text());
  const context=await response.json();
  assert.deepEqual(context.languagePlan.readingSources.map(source=>source.id),['reading-only']);
  assert.deepEqual(context.knowledge.notes.map(note=>note.sourceId),['roadmap-only']);
  assert.equal(context.languagePlan.listeningLocale,null);
  assert.equal(context.languagePlan.speakingLocale,null);
  return context;
}
function withdrawReading(db) {
  db.sqlite.prepare("UPDATE knowledge_links SET subject_id=? WHERE note_id='reading-only-note'").run(other);
}

test('foreign same-topic roadmap coverage still reports the missing owned source',async t=>{
  const {db,job}=await readingDaily(t);
  const context=await readFrozen(await leaseFor(db,job,['plan']));
  assert.deepEqual(context.knowledge.missingForStepIds,['roadmap-1']);
});

test('revoked reading-only metadata cannot leave the context endpoint',async t=>{
  const {db,job}=await readingDaily(t);
  const lease=await leaseFor(db,job,['plan']);
  assert.match(JSON.stringify(await readFrozen(lease)),readingMetadata);
  withdrawReading(db);
  const denied=await contextRoute(lease);
  assert.equal(denied.status,409);
  assert.doesNotMatch(await denied.text(),readingMetadata);
});

for (const withdraw of [false,true]) test(`built-in plan reserves and dispatches only with current reading authority (${withdraw?'revoked':'authorized'})`,async t=>{
  const {db,job,delivered}=await readingDaily(t);
  db.sqlite.prepare("INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at) VALUES(?,1,0,'synthetic','t')").run(subject);
  const prepare=db.prepare;
  let injected=false,calls=0;
  if(withdraw) t.mock.method(db,'prepare',sql=>{
    if(!injected && sql.includes('SET openai_calls=openai_calls+1')) {injected=true;withdrawReading(db);}
    return prepare(sql);
  });
  await consumeOpenAi({messages:[{body:{jobId:job.id},ack:()=>{},retry:()=>{}}]},
    {DB:db,OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-no-provider'},()=> 'Synthetic reading',async (_url,request)=>{
      calls++;
      const context=JSON.parse((await readJob(db,job.id)).context_snapshot);
      assert.deepEqual(context.knowledge.notes.map(note=>note.sourceId),['roadmap-only']);
      assert.match(request.body,readingMetadata);
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(readingResult(context))}]}]});
    });
  assert.equal(injected,withdraw);
  assert.equal(calls,withdraw?0:1);
  assert.equal((await readJob(db,job.id)).openai_calls,calls);
  assert.equal(delivered().length,withdraw?0:1);
});

test('cached reading result is denied after revocation and an exact committed result remains replayable',async t=>{
  const {db,job,delivered}=await readingDaily(t);
  const lease=await leaseFor(db,job,['plan']);
  const body=readingResult(await readFrozen(lease));
  withdrawReading(db);
  assert.equal((await jobRoute(lease,'result',body)).status,409);
  assert.equal(delivered().length,0);
  db.sqlite.prepare("UPDATE knowledge_links SET subject_id=? WHERE note_id='reading-only-note'").run(subject);
  const response=await jobRoute(lease,'result',body);
  assert.equal(response.status,200,await response.clone().text());
  const saved=await response.json();
  assert.equal(delivered().length,1);
  assert.match(delivered()[0].payload,readingMetadata);
  withdrawReading(db);
  assert.deepEqual(await (await jobRoute(lease,'result',body)).json(),{...saved,replayed:true});
  assert.equal(delivered().length,1);
});

for(const withdraw of [false,true]) test(`prepared reading delivery checks authority at its atomic claim (${withdraw?'revoked':'authorized'})`,async t=>{
  const {db,job,delivered}=await readingDaily(t,true);
  const [lease]=await leaseJobs(db,client,{...config,kinds:['plan'],jobId:job.id},'local',new Date());
  assert.equal(lease.jobId,job.id);
  const response=await jobRoute(lease,'result',readingResult(await readFrozen(lease)));
  assert.equal(response.status,200,await response.clone().text());
  assert.deepEqual((await response.json()).outcome,{prepared:true});
  t.mock.timers.setTime(now.getTime());
  db.setSqlClock(now);
  const batch=db.batch;
  let injected=false;
  if(withdraw) t.mock.method(db,'batch',statements=>{
    if(!injected && statements[0]?.sql.includes('UPDATE ai_jobs SET apply_token=')) {injected=true;withdrawReading(db);}
    return batch(statements);
  });
  assert.deepEqual(await applyPreparedDaily(db,now),{failed:0});
  assert.equal(injected,withdraw);
  assert.equal(delivered().length,withdraw?0:1);
  if(!withdraw) assert.match(delivered()[0].payload,readingMetadata);
  assert.equal((await readJob(db,job.id)).status,withdraw?'queued':'succeeded');
});
