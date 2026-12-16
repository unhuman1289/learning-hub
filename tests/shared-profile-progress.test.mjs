import {test} from 'node:test';
import assert from 'node:assert/strict';
import {memoryDb} from './d1-adapter.mjs';
import {readSharedProfileProgress} from '../lib/subjects/shared-profile-progress.ts';

const now=new Date('2026-12-16T13:00:00Z');
const child='prf_00000000000000000001';
const sibling='prf_00000000000000000002';
const guardian='prf_00000000000000000003';
const outsider='prf_00000000000000000004';
const verified='legacy-owner';
const hidden='legacy-hidden';
const book=n=>'sub_'+String(n).padStart(20,'0');
const actor=(id,role='learner',profileMode=true)=>({id,role,profileMode});
const expected={from:'2026-12-07',through:'2026-12-13',attempts:6,correct:2,partial:1,incorrect:3};
const req=(viewer,query='')=>new Request('https://learn.example.test/api/subject?view=profile-progress'+query,
  {headers:viewer===null?{}:{'X-LH-Profile':viewer}});

function seed(t){
  const db=memoryDb({through:'0097'}),sql=db.sqlite;t.after(()=>sql.close());
  for(const id of [child,sibling,guardian,outsider,verified,hidden]){
    sql.prepare("INSERT INTO user(id,name,email,role,status,updated_at,email_verified) VALUES(?,'PRIVATE_NAME',?,'learner','active',1,?)")
      .run(id,id.startsWith('prf_')?'profile+'+id+'@local.invalid':id+'@example.test',Number(!id.startsWith('prf_')));
  }
  sql.exec("INSERT INTO learner_settings(user_id,updated,role) VALUES('legacy-owner','t','adult')");
  sql.exec("INSERT INTO speaking_profile_verifications(learner_id,account_id,generation,verified_at) VALUES('legacy-owner','legacy-owner',1,1)");
  sql.prepare("INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,'t')").run(guardian,child,guardian);
  for(const [n,id] of [[1,child],[2,sibling],[3,child],[4,verified],[5,hidden]]){
    sql.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,source_scope,created_by,created_at,updated_at,profile_text,profile_private_layout)
      VALUES(?,?,?,'ordinary intent','skill','active','notebook',?,'t','t','PRIVATE_DRAFT',1)`).run(book(n),id,'PRIVATE_BOOK_'+n,id);
  }
  function evidence(n,who,i,{day=i%2?'2026-12-12':'2026-12-11',support='none',context='lesson',answer='PRIVATE_ANSWER',done=true,disputed=false,
      attemptNo=1,late=false}={}){
    const stamp=day+'T12:00:00.000Z',scored=late?'2026-12-17T00:00:00Z':stamp,id='fixture-'+n+'-'+i;
    sql.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,completed_at,updated,slot,kind,package_version)
      VALUES(?,?,?,'{}',?,?,?,'extra','review','3')`).run(id,who,book(n),day,done?stamp:null,stamp);
    sql.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,payload,created_at)
      VALUES(?,'i1',?,?,'independent','recognize','short','[]',1,0,'h','{}',?)`).run(id,who,book(n),stamp);
    sql.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,graded_at)
      VALUES(?,?,?,'whole-lesson',?,'hash','graded',?,?)`).run(id+'s',who,id,id+'s',stamp,scored);
    sql.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,
      context,status,current_grade_id,day,created_at) VALUES(?,?,?,?,'i1',?,'[]','recognize',?,?,?,?,'graded',?,?,?)`)
      .run(id+'a',id+'s',who,id,book(n),attemptNo,answer,support,context,id+'g',day,stamp);
    sql.prepare("INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at) VALUES(?,?,'auto',?,0,'PRIVATE_FEEDBACK',?)")
      .run(id+'g',id+'a',i<2?'correct':i===2?'partial':'incorrect',scored);
    if(disputed)sql.prepare("INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,status,created_at) VALUES(?,?,?,?,?,'other','PRIVATE_DISPUTE','open',?)")
      .run(id+'d',id+'a',id+'g',who,who,stamp);
  }
  const read=(who,request,id=book(1),currentAuth)=>readSharedProfileProgress(db,who,request,id,' legacy-owner ',now,currentAuth);
  return {db,sql,evidence,read};
}
test('real local counts use only same-book finalized first attempts, never send draft, change grades or invent missing data',async t=>{
  const {sql,evidence,read}=seed(t);
  for(let i=0;i<6;i++)evidence(1,child,i);
  [ {answer:''},{done:false},{disputed:true},{support:'solution'},{context:'review'},{day:'2026-12-15'},{late:true},{attemptNo:2} ]
    .forEach((patch,i)=>evidence(1,child,i+10,patch));
  for(let i=0;i<5;i++){evidence(3,child,i);evidence(2,sibling,i);}
  const before=sql.prepare('SELECT total_changes() n').get().n;
  const local=await read(actor(child),req(child));
  assert.deepEqual(local,{status:200,recent:expected});
  assert.doesNotMatch(JSON.stringify(local),/PRIVATE_|goal|grade|feedback|name/);
  assert.deepEqual(await read(actor(child),req(child),book(3)),{status:200,recent:null});
  assert.deepEqual(await read(actor(sibling),req(sibling),book(2)),{status:200,recent:null});
  assert.equal(sql.prepare('SELECT total_changes() n').get().n,before);
});

test('missing/stale actor, mismatched books, other profile and generic household manager cannot get counts',async t=>{
  const {read}=seed(t);
  for(const header of [null,sibling])assert.deepEqual(await read(actor(child),req(header)),{status:403});
  for(const who of [actor(child,'admin'),actor(child,'learner',false),actor(guardian,'admin'),actor(outsider)])
    assert.deepEqual(await read(who,req(who.id,'&learner='+child)),{status:404});
  assert.deepEqual(await read(actor(child),req(child),book(2)),{status:404});
  assert.deepEqual(await read(actor(child),req(child,'&learner='+child)),{status:404});
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+child+'&learner='+sibling)),{status:404});
  assert.deepEqual(await read(actor(verified),req(verified),book(2),async()=>true),{status:404});
  assert.deepEqual(await read(actor(hidden),req(hidden),book(5)),{status:404});
});

test('explicit guardian is limited to the exact active child/book and removal immediately stops the read',async t=>{
  const {sql,evidence,read}=seed(t);
  for(let i=0;i<6;i++)evidence(1,child,i);
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+child)),{status:200,recent:expected});
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+sibling),book(2)),{status:404});
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+child),book(2)),{status:404});
  sql.prepare('DELETE FROM guardians WHERE guardian_id=? AND learner_id=?').run(guardian,child);
  assert.deepEqual(await read(actor(guardian),req(guardian,'&learner='+child)),{status:404});
  sql.prepare("UPDATE user SET status='disabled' WHERE id=?").run(child);
  assert.deepEqual(await read(actor(child),req(child)),{status:404});
});


test('same-account learner sees local progress as picker only; current private owner keeps the protected editor view',async t=>{
  const {evidence,read}=seed(t);
  for(let i=0;i<6;i++)evidence(4,verified,i);
  assert.deepEqual(await read(actor(verified),req(verified),book(4),async()=>false),{status:200,recent:expected});
  assert.deepEqual(await read(actor(verified),req(verified),book(4),async()=>true),{status:200,recent:null});
  assert.deepEqual(await read(actor(verified,'admin'),req(verified),book(4),async()=>false),{status:404});
});
