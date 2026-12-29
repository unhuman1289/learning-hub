import { autoGradeStructured } from '../lib/evidence/autograde.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { memoryDb } from './d1-adapter.mjs';
import { book, secondBook, demo, ticketLesson, skillFor, good, wrong, partial } from './fixtures/partial-credit.mjs';
import { insertLessonV2, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { saveDraft } from '../lib/lesson-v2/actions.ts';
import { lessonPackageV2 } from '../lib/contracts/lesson-items.ts';
import { parseSubmission, submitLesson, readLessonSubmissions, reconcileLessonSubmission } from '../lib/evidence/submit.ts';

const owner='demo-adult', peer='demo-peer', peerLesson='les_ae000000000000000007';
const now=new Date('2026-12-01T10:00:00.000Z');
const single=(id,answer)=>({[id]:{answer}});
const order=steps=>single('i2',JSON.stringify(steps));
const match=pairs=>single('i1',JSON.stringify(pairs));

async function setup(t,ids=[demo.ticket]){
  const db=memoryDb({through:'0113'});
  t.after(()=>db.sqlite.close());
  db.setSqlClock(now);
  const stamp=now.toISOString();
  const run=(sql,...args)=>db.sqlite.prepare(sql).run(...args);
  const one=(sql,...args)=>db.sqlite.prepare(sql).get(...args);
  for(const person of [owner,peer]){
    run("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner','active',1)",person,person+'@example.test');
  }
  for(const subject of [book,secondBook]){
    const person=ids.includes(peerLesson)&&subject===secondBook?peer:owner;
    run("INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES(?,?,?,'skill','active',?,?,?)",
      subject,person,subject===book?'Travel':'Timetable',person,stamp,stamp);
    run("INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at) VALUES(?,?,?,'travel','Đọc vé','active','user',?,?)",
      skillFor(subject),subject,person,stamp,stamp);
  }
  let counter=0;
  for(const id of ids){
    const subjectId=[demo.other,peerLesson].includes(id)?secondBook:book;
    const learnerId=id===peerLesson?peer:owner;
    await insertLessonV2(db,{id,learnerId,subjectId,day:'2026-11-'+String(++counter).padStart(2,'0'),
      lesson:ticketLesson(subjectId,id===demo.revision?2:1),now});
  }
  const submit=(answers,{id=demo.ticket,person=owner,key=randomUUID(),revision=0}={})=>
    submitLesson(db,person,id,parseSubmission({clientSubmissionId:key,draftRevision:revision,...(answers&&{answers})}),
      now,db);
  const history=(id=demo.ticket,person=owner)=>readLessonSubmissions(db,person,id);
  const bytes=id=>one('SELECT payload FROM learning_lessons WHERE id=?',id).payload;
  const counts=()=>['attempts','grades','submissions','assessment_work','ai_jobs','skill_states'].map(
    table=>one('SELECT count(*) n FROM '+table).n);
  return {db,run,one,submit,history,bytes,counts};
}

test('completed but partly incorrect answers and missing slots retain the issued denominator',async t=>{
  const {submit}=await setup(t,[demo.ticket,demo.other,demo.classic,demo.revision]);
  for(const [id,pairs,steps] of [
    [demo.ticket,wrong,['buy','board','check']],
    [demo.other,partial,['buy']],
    [demo.classic,match({a:'z',b:'',c:null}),[null,'check','']],
    [demo.revision,match({b:'x'}),['check']],
  ]){
    const result=await submit({...pairs,...order(steps)},{id});
    assert.equal(result.status,'graded');
    assert.equal(result.attempts.length,2);
    for(const a of result.attempts){
      assert.equal(a.result,'partial');
      assert.equal(a.score,1/3);
    }
  }
});

test('best positional score is taken over every allowed order, with gaps kept in place',()=>{
  const key={type:'order',sequence:['buy','check','board'],sequences:[
    ['check','buy','board'],['check','board','buy'],['board','check','buy'],['board','buy','check']]};
  for(const correct of [key.sequence,...key.sequences]){
    assert.equal(autoGradeStructured(key,JSON.stringify(correct)).score,1);
    assert.equal(autoGradeStructured(key,JSON.stringify(correct.slice(0,2))).score,2/3);
  }
  assert.equal(autoGradeStructured(key,'[null,null,"check"]').score,1/3);
  assert.equal(autoGradeStructured(key,'["buy","check","board","ghost"]').score,0);
  assert.equal(autoGradeStructured({type:'match',pairs:[['a','z'],['b','y']]},'{"a":"z","b":"y","x":""}').score,0);
});

test('actual V3 match is independent of member order',async t=>{
  const {submit}=await setup(t);
  const result=await submit(match({c:'x',a:'z',b:'y'}));
  assert.equal(result.attempts[0].result,'correct');
  assert.equal(result.attempts[0].score,1);
});

test('invalid maps including duplicate escaped JSON members have no receipt or skill effects',async t=>{
  const {submit,counts}=await setup(t);
  const initial=counts();
  for(const answer of ['{"a":"ghost"}','{"a":"z","b":"z","c":"x"}','{"a":"z","b":"y","q":"x"}',
    '{"a":"z","b":"y","c":"x","d":"x"}','{"a":"x","a":"z","b":"y","c":"x"}',
    '{"\\u0061":"x","a":"z","b":"y","c":"x"}','{"a":"z","b":"y","c":["x"]}','[]','null','not-json']){
    await assert.rejects(submit(single('i1',answer)),{status:400,code:'invalid_response_ids'},answer);
    assert.deepEqual(counts(),initial);
  }
});

test('primary and declared alternate are both accepted on the existing submission writer',async t=>{
  const {submit}=await setup(t,[demo.ticket,demo.other]);
  for(const [id,steps] of [[demo.ticket,['buy','check','board']],[demo.other,['check','buy','board']]]){
    const result=await submit(order(steps),{id});
    assert.equal(result.attempts[0].result,'correct');
    assert.equal(result.aiPending,false);
  }
});

test('duplicate, extra, malformed and foreign steps reject the batch before recording any grade',async t=>{
  const {submit,counts}=await setup(t);
  const initial=counts();
  for(const steps of [['buy','buy','board'],['buy','check','board','ghost'],['buy','check','unknown'],[1,2,3],['buy',{}],{}]){
    await assert.rejects(submit({...good,...order(steps)}),{status:400,code:'invalid_response_ids'});
    assert.deepEqual(counts(),initial);
  }
});

test('a saved partial draft can be submitted unchanged and corrected on a fresh request',async t=>{
  const {db,submit,history,one}=await setup(t);
  const {revision}=await saveDraft(db,owner,demo.ticket,{revision:0,answers:partial},now);
  const a=await submit(undefined,{revision});
  assert.equal(a.attempts[0].score,1/3);
  const next=one('SELECT draft_revision FROM learning_lessons WHERE id=?',demo.ticket).draft_revision;
  const b=await submit(good,{revision:next});
  assert.equal(b.attempts[0].score,1);
  const receipts=await history();
  assert.equal(receipts.length,2);
  assert.equal(receipts.find(r=>r.id===a.id).attempts[0].score,1/3);
});

test('one immutable request key, readback after an uncertain ACK and conflict on changed content',async t=>{
  const {db,submit,history}=await setup(t);
  const key=randomUUID();
  const a=await submit(good,{key});
  const b=await submit(good,{key});
  assert.equal(a.id,b.id);assert.equal(b.replayed,true);
  await assert.rejects(submit(wrong,{key}),{status:409,code:'submission_conflict'});
  const readback=await reconcileLessonSubmission(db,owner,demo.ticket,key);
  assert.equal(readback.submission.id,a.id);
  assert.equal((await history()).length,1);
});

test('real V2 package remains unchanged and receives no comparison flag',async t=>{
  const pack=lessonPackageV2.parse(JSON.parse(readFileSync(new URL('../fixtures/contracts/lesson-v2/deutsch-modalverb.json',import.meta.url))));
  const before=JSON.stringify(pack);
  const {db,bytes}=await setup(t,[]);
  await insertLessonV2(db,{id:demo.classic,learnerId:owner,subjectId:book,day:'2026-11-18',lesson:pack,now});
  const view=await readLessonV2(db,owner,demo.classic);
  assert(!view.items.some(i=>Object.hasOwn(i,'completeOnly')));
  assert.equal(bytes(demo.classic),before);
  assert.equal(JSON.stringify(pack),before);
});

test('V3 source bytes and IDs preserved, no keys, solutions or hashes on initial display',async t=>{
  const {db,bytes}=await setup(t);
  const before=bytes(demo.ticket);
  const view=await readLessonV2(db,owner,demo.ticket);
  assert.deepEqual(view.items.map(item=>item.id),['i1','i2','i3']);
  assert(!view.items.some(item=>item.completeOnly));
  for (const item of view.items)assert(!item.key&&!item.solution&&!item.revealed.solution&&!item.digest);
  assert.equal(bytes(demo.ticket),before);
});

test('order uses the existing draft and submission flow for the accepted alternate',async t=>{
  const {db,submit,one}=await setup(t);
  const {revision}=await saveDraft(db,owner,demo.ticket,{revision:0,answers:good},now);
  const result=await submit(undefined,{revision});
  assert.equal(result.status,'graded');assert.equal(result.attempts.length,3);
  assert(result.attempts.every(a=>a.result==='correct'&&a.score===1));
  assert.equal(one('SELECT count(*) n FROM ai_jobs').n,0);
});

test('partial draft survives invalid submission. Atomic validation covers the whole request',async t=>{
  const {db,submit,one,counts}=await setup(t);
  const initial=counts();
  const {revision}=await saveDraft(db,owner,demo.ticket,{revision:0,answers:partial},now);
  const previous=one('SELECT draft,draft_revision FROM learning_lessons WHERE id=?',demo.ticket);
  await assert.rejects(submit({...good,...order(['buy','buy','board'])},{revision}),{status:400});
  assert.deepEqual(one('SELECT draft,draft_revision FROM learning_lessons WHERE id=?',demo.ticket),previous);
  assert.deepEqual(counts(),initial);
  const corrected=await submit(good,{revision});
  assert.equal(corrected.status,'graded');
});

test('Same exercise across two synthetic learners with different books, histories and grades',async t=>{
  const {submit,history}=await setup(t,[demo.ticket,peerLesson]);
  const a=await submit(good);
  const b=await submit(wrong,{id:peerLesson,person:peer});
  assert.equal((await history())[0].id,a.id);
  assert.equal((await history(peerLesson,peer))[0].id,b.id);
  assert.notEqual(a.attempts[0].score,b.attempts[0].score);
  await assert.rejects(submit(good,{id:peerLesson}),{status:404});
});

test('additive revision preserves historical bytes and cannot replace a prior grade on replay',async t=>{
  const {submit,bytes,one}=await setup(t,[demo.ticket,demo.revision]);
  const old=bytes(demo.ticket), key=randomUUID();
  await submit(good,{key});
  const grade=()=>one("SELECT g.* FROM grades g JOIN attempts a ON a.id=g.attempt_id WHERE a.lesson_id=? AND a.item_id='i1'",demo.ticket);
  const oldGrade=grade();
  await submit(match({a:'z',b:'x',c:'y'}),{id:demo.revision});
  const replay=await submit(good,{key});
  assert.equal(replay.replayed,true);
  assert.equal(bytes(demo.ticket),old);
  assert.deepEqual(grade(),oldGrade);
  assert.equal(oldGrade.score,1);
});

test('unanswered items may stay blank alongside valid work and do not receive guessed grades',async t=>{
  const {submit}=await setup(t);
  const result=await submit({i1:{answer:'{}'},i2:good.i2});
  assert.deepEqual(result.attempts.map(a=>a.item_id),['i2']);
});
