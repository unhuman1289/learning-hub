import {test} from 'node:test';
import assert from 'node:assert/strict';
import {memoryDb} from './d1-adapter.mjs';
import {updateSubject,subjectWithRoadmap} from '../lib/subjects/service.ts';
import {makeInitialNotebookProfile} from '../lib/subjects/canonical-profile.mjs';
import {refreshCanonicalNotebookProfiles} from '../lib/subjects/canonical-profile-weekly.ts';
import {loadWorker,tick} from './fixtures/weekly-worker.mjs';
import {householdMode} from '../lib/household.ts';
import * as weeklySchedule from '../lib/knowledge/weekly-schedule.mjs';

const scheduled=new Date('2026-12-20T03:10:00.000Z'), weekly=(db,extra={})=>refreshCanonicalNotebookProfiles(db,scheduled,{enabled:true,clock:()=>scheduled,...extra});
const personal={sql:'1=1',params:[]};
const initial='Try branches and conditions independently.';
const privacy='PRIVATE_NOTE_CANARY';
const manual='My own assessment; please keep these words.';
function data(t){
  const db=memoryDb({through:'0097'}),sql=db.sqlite;t.after(()=>sql.close());
  sql.exec('INSERT INTO notebook_profile_storage_gate VALUES(1,1)');
  function book(id,owner,{scope='supplemental',sensitivity='normal',seededGoal=initial}={}){
    sql.prepare("INSERT OR IGNORE INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner','active',1)").run(owner,owner+'@example.test');
    sql.prepare("INSERT OR IGNORE INTO learner_settings(user_id,updated,role) VALUES(?,'t','adult')").run(owner);
    sql.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,source_scope,
      source_scope_review_pending,ai_enabled,created_by,created_at,updated_at)
      VALUES(?,?,?,?,'skill','active',?,?,0,1,?,'t','t')`).run(id,owner,id,seededGoal,sensitivity,scope,owner);
    return {id,owner};
  }
  function evidence(scope,n,{answer='RAW_ANSWER_CANARY',assistance='none',markedDate,lessonDone=true,result='incorrect',disputed=false,
      attemptDay, gradedAt, context='lesson'}={}){
    const day=attemptDay??(n%2?'2026-12-12':'2026-12-11');
    const stamp=markedDate??day+'T12:00:00.000Z';
    const scored=gradedAt??stamp;
    const id=scope.id+'-'+n, owner=scope.owner;
    sql.prepare(`INSERT INTO learning_lessons(id,user_id,payload,assigned_date,completed_at,updated,subject_id,package_version,template,kind,slot)
      VALUES(?,?,'{}',?,?,?,?,'3','reading','new','extra')`).run(id,owner,day,lessonDone?stamp:null,stamp,scope.id);
    sql.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,payload,created_at)
      VALUES(?,'i1',?,?,'independent','recognize','short','[]',1,0,'h','{}',?)`).run(id,owner,scope.id,stamp);
    sql.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,graded_at)
      VALUES(?,?,?,'whole-lesson',?,'hash','graded',?,?)`).run(id+'s',owner,id,id+'s',stamp,scored);
    sql.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,
      context,status,current_grade_id,day,created_at) VALUES(?,?,?,?,'i1',?,'[]','recognize',1,?,?,?,'graded',?,?,?)`)
      .run(id+'a',id+'s',owner,id,scope.id,answer,assistance,context,id+'g',day,stamp);
    sql.prepare("INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at) VALUES(?,?,'auto',?,0,'PRIVATE_FEEDBACK_CANARY',?)")
      .run(id+'g',id+'a',result,scored);
    if(disputed)sql.prepare("INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,status,created_at) VALUES(?,?,?,?,?,'other','private','open',?)")
      .run(id+'d',id+'a',id+'g',owner,owner,stamp);
  }
  const row=scope=>sql.prepare('SELECT * FROM subjects WHERE id=? AND learner_id=?').get(scope.id,scope.owner);
  const fill=scope=>Array.from({length:6},(_,i)=>evidence(scope,i,{result:i<2?'correct':i===2?'partial':'incorrect'}));
  async function draft(scope){
    const p=makeInitialNotebookProfile(initial,'Self-study');
    sql.prepare('UPDATE subjects SET profile_text=?,profile_auto_assessment=?,profile_private_layout=1 WHERE id=?')
      .run(p.text+'\n'+privacy,p.autoAssessment,scope.id);
  }
  return {db,sql,book,evidence,row,fill,draft};
}

test('canonical weekly is local and repeatable; actual last closed week scores update only the owned section',async t=>{
  const {db,book,fill,evidence,row,draft}=data(t);
  const a=book('one','owner'), b=book('two','peer'), old=book('legacy','owner'), absent=book('empty','owner',{seededGoal:''});
  await draft(a);fill(a);fill(old);fill(absent);
  evidence(b,0);
  [ {answer:''},{lessonDone:false},{disputed:true},{assistance:'solution'},{context:'review'},
    {attemptDay:'2026-12-15'},{gradedAt:'2026-12-23T00:00:00.000Z'} ].forEach((patch,i)=>evidence(a,i+10,patch));
  const result=await weekly(db);
  assert.equal(result.changed,2);
  assert.match(row(a).profile_text,/6 câu tự làm lần đầu trong 2 ngày, 2 đúng, 1 đúng một phần, 3 chưa đúng/);
  assert.ok(row(a).profile_text.endsWith(privacy));
  assert.equal(row(a).goal,initial);
  assert.doesNotMatch(row(a).profile_text,/RAW_ANSWER|PRIVATE_FEEDBACK/);
  const local=(await subjectWithRoadmap(db,a.owner,a.id,personal)).subject.goal;
  assert.equal(local,row(a).profile_text);
  assert.equal((await subjectWithRoadmap(db,a.owner,a.id)).subject.goal,initial);
  assert.ok(row(old).profile_text.startsWith(initial+'\n\nĐánh giá gần đây:'));
  assert.equal(row(b).profile_text,null);
  assert.equal(row(absent).profile_text,null);
  assert.equal(row(a).profile_review_week,'2026-12-13');
  assert.equal((await weekly(db)).changed,0);
});

test('manual assessment overwrite, deleted section, explicit blank and cross-profile proof do not auto-refresh',async t=>{
  const {db,book,fill,evidence,row,draft}=data(t);
  const a=book('one','owner'), b=book('two','owner'), c=book('three','owner'),
    peer=book('peer','peer');
  for(const scope of [a,b,c,peer])await draft(scope);
  for(const scope of [a,b,c])fill(scope);
  await updateSubject(db,a.owner,a.id,{revision:row(a).revision,goal:row(a).profile_text.replace(row(a).profile_auto_assessment,manual)},scheduled,personal);
  await updateSubject(db,b.owner,b.id,{revision:row(b).revision,goal:row(b).profile_text.replace(row(b).profile_auto_assessment,'')},scheduled,personal);
  await updateSubject(db,c.owner,c.id,{revision:row(c).revision,goal:''},scheduled,personal);
  const snapshot=[a,b,c,peer].map(row);
  assert.equal((await weekly(db)).changed,0);
  assert.deepEqual([a,b,c,peer].map(scope=>row(scope).profile_text),snapshot.map(x=>x.profile_text));
  assert.equal(row(a).profile_auto_assessment,'');
  assert.equal(row(b).profile_auto_assessment,'');
  assert.equal(row(c).profile_text,'');
});

test('local weekly evidence covers owner books across source, clinical, legacy and learning profile policies; delegated books require adoption',async t=>{
  const {db,sql,book,fill,row,draft}=data(t);
  const local=book('local','private-owner',{scope:'notebook'}),
    sensitive=book('sensitive','clinical-owner',{scope:'notebook',sensitivity:'clinical'}),
    child=book('child','young-owner',{scope:null}),
    legacy=book('legacy-linked','legacy-owner'),
    guardian=book('guardian-home','guardian-owner'),
    adopted=book('adopted','adopting-owner'),
    unadopted=book('unadopted','other-owner'),
    delegatedPlain=book('plain','other-owner'),
    paused=book('paused','legacy-owner'),
    system=book('system','legacy-owner'),
    inactive=book('inactive','inactive-owner');
  for(const scope of [local,sensitive,child,legacy,guardian,adopted,unadopted,delegatedPlain,paused,system,inactive]) {
    if(scope!==delegatedPlain)await draft(scope);
    fill(scope);
  }
  sql.exec(`UPDATE subjects SET ai_enabled=0,source_scope_review_pending=1 WHERE id='local';
    UPDATE subjects SET legacy_track='Deutsch' WHERE id='legacy-linked';
    UPDATE learner_settings SET role='child' WHERE user_id='young-owner';
    UPDATE subjects SET created_by='guardian-owner' WHERE id IN ('adopted','unadopted','plain');
    UPDATE subjects SET status='paused' WHERE id='paused';
    UPDATE subjects SET system_kind='connect' WHERE id='system';
    UPDATE user SET status='archived' WHERE id='inactive-owner';
    INSERT INTO guardians(guardian_id,learner_id,created_by,created_at)
      VALUES('guardian-owner','young-owner','guardian-owner','t');`);
  await updateSubject(db,delegatedPlain.owner,delegatedPlain.id,{revision:row(delegatedPlain).revision,goal:initial+' More.'},scheduled);
  await assert.rejects(updateSubject(db,adopted.owner,adopted.id,{revision:row(adopted).revision,goal:row(adopted).profile_text+' owner note'},scheduled),{status:403});
  await updateSubject(db,adopted.owner,adopted.id,{revision:row(adopted).revision,goal:row(adopted).profile_text+' owner note'},scheduled,personal);
  const before=Object.fromEntries([local,sensitive,child,legacy,guardian,adopted,unadopted,delegatedPlain,paused,system,inactive].map(scope=>[scope.id,row(scope)]));
  const result=await weekly(db);
  assert.equal(result.changed,6);
  for(const scope of [local,sensitive,child,legacy,guardian,adopted]) {
    const saved=row(scope);
    assert.match(saved.profile_text,/6 câu tự làm lần đầu/);
    assert.ok(saved.profile_text.endsWith(scope===adopted?privacy+' owner note':privacy));
    for(const key of ['goal','source_scope','source_scope_review_pending','ai_enabled','sensitivity','created_by'])
      assert.equal(saved[key],before[scope.id][key],scope.id+' '+key);
    assert.equal((await subjectWithRoadmap(db,scope.owner,scope.id)).subject.goal,before[scope.id].goal);
    assert.equal((await subjectWithRoadmap(db,scope.owner,scope.id,personal)).subject.goal,saved.profile_text);
    if(scope!==guardian)await assert.rejects(subjectWithRoadmap(db,'guardian-owner',scope.id),{status:404});
  }
  for(const scope of [unadopted,delegatedPlain,paused,system,inactive])assert.deepEqual(row(scope),before[scope.id],scope.id);
});

test('shared weekly requires genuine same-account verification and fences revocation at save',async t=>{
  const {db,sql,book,fill,row,draft}=data(t);
  const own=book('own','self'), child=book('child','young'), other=book('other','unverified'),
    cross=book('cross','not-owner'), revoked=book('revoked','no-longer'), hidden=book('hidden','hidden-owner'),
    inactive=book('inactive','inactive-owner');
  for(const scope of [own,child,other,cross,revoked,hidden,inactive]){ await draft(scope);fill(scope); }
  sql.exec(`UPDATE user SET email_verified=1;
    UPDATE learner_settings SET role='child' WHERE user_id='young';
    UPDATE user SET status='disabled' WHERE id='inactive-owner';
    INSERT INTO speaking_profile_verifications(learner_id,account_id,generation,verified_at)
      VALUES('self','self',1,1),('young','young',1,1),('not-owner','self',1,1),('no-longer','no-longer',1,1),('hidden-owner','hidden-owner',1,1),('inactive-owner','inactive-owner',1,1);`);
  const original=Object.fromEntries([own,child,other,cross,revoked,hidden,inactive].map(scope=>[scope.id,row(scope)]));
  let updates=0;
  const wrapped={...db,prepare(query){
    // 'own' orders first; change the second already-calculated proof
    // immediately before its DB write and require the atomic re-check.
    if(query.includes('UPDATE subjects AS s SET profile_review_week')&&++updates===2)
      sql.exec("UPDATE speaking_profile_verifications SET verified_at=NULL WHERE learner_id='no-longer'");
    return db.prepare(query);
  }};
  const applied=await weekly(wrapped,{sharedHousehold:true,householdLegacyIds:' self ,young,unverified,not-owner,no-longer,inactive-owner'});
  assert.equal(updates,2);
  assert.equal(applied.changed,1);
  assert.equal(applied.conflicts,1);
  assert.match(row(own).profile_text,/6 câu tự làm lần đầu/);
  for(const who of [child,other,cross,revoked,hidden,inactive])assert.deepEqual(row(who),original[who.id],who.id);
  assert.equal((await subjectWithRoadmap(db,own.owner,own.id)).subject.goal,initial);
});

test('owner revision and evidence dispute changed after the read invalidate the atomic update',async t=>{
  for(const reason of ['owner','evidence','admission']){
    const {db,sql,book,fill,row,draft}=data(t);
    const a=book('one','owner');await draft(a);fill(a);
    let raced=false;
    const wrapped={...db,prepare(query){
      if(query.includes('UPDATE subjects AS s SET profile_review_week')&&!raced){
        raced=true;
        if(reason==='owner')sql.prepare("UPDATE subjects SET profile_text=profile_text||?,revision=revision+1 WHERE id=?").run('\nowner wrote',a.id);
        else if(reason==='admission')sql.prepare('UPDATE notebook_profile_storage_gate SET enabled=0 WHERE id=1').run();
        else sql.prepare("INSERT INTO disputes(id,attempt_id,grade_id,learner_id,raised_by,reason,message,status,created_at) VALUES('d','one-0a','one-0g','owner','owner','other','private','open',?)").run(scheduled.toISOString());
      }
      return db.prepare(query);
    }};
    assert.equal((await weekly(wrapped)).conflicts,1,reason);
    assert.ok(raced);
    assert.equal(row(a).profile_review_week,null);
    assert.doesNotMatch(row(a).profile_text,/6 câu tự làm/);
  }
});

test('default-off actual Worker, bounded pass, next tick resumes without changing sparse profiles',async t=>{
  const {db,sql,book}=data(t);
  for(let i=0;i<15;i++)book('book-'+i,'one-owner');
  const called=[];
  const worker=await loadWorker({runWeeklyKnowledgeMaintenance:async()=>({status:'verified'})},weeklySchedule,{
    '../lib/household':{householdMode},
    '../lib/subjects/canonical-profile-weekly':{refreshCanonicalNotebookProfiles(...args){
      called.push({at:args[1].toISOString(),shared:args[2].sharedHousehold});
      return refreshCanonicalNotebookProfiles(args[0],args[1],{...args[2],clock:()=>args[1]});
    }},
  });
  const marked=()=>sql.prepare('SELECT count(*) n FROM subjects WHERE profile_review_week IS NOT NULL').get().n;
  await tick(worker,db,scheduled.toISOString());
  await tick(worker,db,scheduled.toISOString(),'*/5 * * * *',{NOTEBOOK_CANONICAL_PROFILE_WEEKLY:'true'});
  assert.equal(called.length,0);
  assert.equal(marked(),0);
  await tick(worker,db,scheduled.toISOString(),'*/5 * * * *',{NOTEBOOK_CANONICAL_PROFILE_WEEKLY:'1',HOUSEHOLD_GATE:''});
  assert.equal(called.length,1);
  assert.equal(marked(),12);
  await tick(worker,db,'2026-12-20T03:20:00.000Z','*/5 * * * *',{NOTEBOOK_CANONICAL_PROFILE_WEEKLY:'1',HOUSEHOLD_GATE:''});
  assert.equal(marked(),15);
  await tick(worker,db,'2026-12-20T03:30:00.000Z','*/5 * * * *',{NOTEBOOK_CANONICAL_PROFILE_WEEKLY:'1',HOUSEHOLD_GATE:'passphrase'});
  assert.equal(called.at(-1).shared,true);
  assert.equal(sql.prepare('SELECT count(*) n FROM subjects WHERE profile_text IS NOT NULL OR revision<>0').get().n,0);
});

test('actual Workerd D1 week gate persists private evidence without modifying guidance',async t=>{
  const local=data(t), a=local.book('workerd-book','owner'), c=local.book('unverified-book','child');
  for(const scope of [a,c]){await local.draft(scope);local.fill(scope);}
  local.sql.exec(`UPDATE user SET email_verified=1 WHERE id='owner';
    UPDATE learner_settings SET role='child' WHERE user_id='child';
    INSERT INTO speaking_profile_verifications(learner_id,account_id,generation,verified_at) VALUES('owner','owner',1,1);`);
  const {Miniflare}=await import('miniflare');
  const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'canonical-profile-weekly-fixture'},compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat']});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const defs=local.sql.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await db.batch(defs.map(entry=>db.prepare(entry.sql)));
  for(const tbl of ['user','learner_settings','speaking_profile_verifications','notebook_profile_storage_gate','subjects','learning_lessons','lesson_items','submissions','attempts','grades']){
    const rows=local.sql.prepare('SELECT * FROM "'+tbl+'"').all();
    if(rows.length)await db.batch(rows.map(row=>db.prepare('INSERT INTO "'+tbl+'"('+
      Object.keys(row).map(x=>'"'+x+'"').join(',')+') VALUES('+Object.keys(row).map(()=>'?').join(',')+')').bind(...Object.values(row))));
  }
  assert.equal((await weekly(db,{sharedHousehold:true,householdLegacyIds:'owner,child'})).changed,1);
  assert.equal(await db.prepare("SELECT 1 FROM subjects WHERE id='unverified-book' AND profile_review_week IS NOT NULL").first(),null);
  const saved=await db.prepare("SELECT goal,profile_text FROM subjects WHERE id='workerd-book'").first();
  assert.equal(saved.goal,initial);
  assert.match(saved.profile_text,/6 câu tự làm lần đầu/);
  assert.ok(saved.profile_text.endsWith(privacy));
});
