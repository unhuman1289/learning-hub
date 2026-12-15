import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { seedHistorical, learner, otherLearner, subject, now } from './fixtures/unified-assignment.mjs';
import { createRequest, parseRequest } from '../lib/requests/service.ts';
import { sha256Hex } from '../lib/hash.ts';

function fixture(t) {
  const db=memoryDb({through:'0080'});
  const s=db.sqlite;
  t.after(()=>s.close());
  seedHistorical(db);
  s.exec("UPDATE subjects SET legacy_track='MTB'");
  const dispatch=[];
  const bindings={OPENAI_ENABLED:'true', AI_QUEUE:{async send({jobId}){
    assert.equal(s.prepare(`SELECT count(*) n FROM learner_requests r JOIN ai_jobs j ON j.id=r.job_id
      WHERE j.id=? AND j.ref_id=r.id AND r.learner_id=j.learner_id AND r.status='in_job'`).get(jobId).n,1);
    dispatch.push(jobId);
  }}};
  const body={kind:'extra_practice',urgency:'now',subjectId:subject,text:'Học số học',clientRequestId:crypto.randomUUID()};
  const send=(input=body,env=bindings,actor=learner)=>createRequest(db,env,learner,actor,parseRequest(input),now);
  const counts=()=>[s.prepare('SELECT count(*) n FROM learner_requests').get().n,
    s.prepare("SELECT count(*) n FROM ai_jobs WHERE purpose='request'").get().n];
  return {db,s,body,send,dispatch,counts};
}

test('simultaneous initial submissions commit a single linked pair before dispatch',async t=>{
  const {s,body,send,dispatch,counts}=fixture(t);
  const history=()=>['learning_lessons','ai_jobs','daily_cron_runs','audio_assets'].map(table=>
    s.prepare('SELECT * FROM '+table+(table==='ai_jobs'?" WHERE purpose<>'request'":'')).all());
  const before=history();
  const [a,b]=await Promise.all([send(),send()]);
  assert.equal(a.id,b.id);
  assert.equal(a.status,'in_job');
  assert.deepEqual(counts(),[1,1]);
  assert.equal(dispatch.length,1);
  await assert.rejects(send({...body,text:'Khác'}),{status:409});
  await assert.rejects(send({...body,sourceScope:'notebook'}),{status:409});
  await assert.rejects(send(body,{},otherLearner),{status:403});
  assert.notEqual((await send({...body,clientRequestId:crypto.randomUUID()})).id,a.id);
  assert.deepEqual(counts(),[2,2]);
  assert.deepEqual(history(),before);
});

test('missing receipt rolls back the job and uncertain commit is read back without a second job',async t=>{
  const {db,s,send,counts,dispatch}=fixture(t);
  s.exec("CREATE TRIGGER skip_new BEFORE INSERT ON learner_requests BEGIN SELECT RAISE(IGNORE); END");
  await assert.rejects(send());
  assert.deepEqual(counts(),[0,0]);
  assert.equal(dispatch.length,0);
  s.exec("DROP TRIGGER skip_new");
  const batch=db.batch.bind(db);
  db.batch=async statements=>{await batch(statements);throw Error('lost D1 reply');};
  const receipt=await send();
  assert.equal(receipt.status,'in_job');
  assert.equal((await send()).id,receipt.id);
  assert.deepEqual(counts(),[1,1]);
});

test('never attach to an old orphan or rewrite it even when the request key matches',async t=>{
  const {s,body,send,counts}=fixture(t);
  const ref='req_'+(await sha256Hex(learner+':'+body.clientRequestId)).slice(0,20);
  s.prepare("UPDATE ai_jobs SET purpose='request',ref_id=?,dedupe_key=?").run(ref,'plan:request:old-owner:'+ref);
  const before=s.prepare('SELECT * FROM ai_jobs').get();
  await assert.rejects(send());
  assert.deepEqual(counts(),[0,1]);
  assert.deepEqual(s.prepare('SELECT * FROM ai_jobs').get(),before);
});

test('preserve unkeyed old clients, reject invalid envelopes, enforce daily cap and retry same key after refusal',async t=>{
  const {send,body,counts}=fixture(t);
  for(const patch of [{clientRequestId:'bad'},{kind:'note'},{urgency:'tonight'},{text:42}])
    assert.throws(()=>parseRequest({...body,...patch}),{status:400});
  await assert.rejects(send(body,{AI_JOBS_DAILY_CAP:'1'}),{status:429});
  assert.deepEqual(counts(),[0,0]);
  const keyed=await send();
  const old=await send({kind:body.kind,subjectId:subject,text:body.text,urgency:'now'});
  assert.notEqual(old.id,keyed.id);
  assert.deepEqual(counts(),[2,2]);
});
