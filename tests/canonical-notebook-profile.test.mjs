import {test} from 'node:test';
import assert from 'node:assert/strict';
import {memoryDb} from './d1-adapter.mjs';
import {editCanonicalNotebookProfile,makeInitialNotebookProfile,patchCanonicalAssessment} from '../lib/subjects/canonical-profile.mjs';
import {updateSubject,subjectWithRoadmap,listSubjects} from '../lib/subjects/service.ts';
import {inventory} from '../lib/knowledge/service.ts';
import {createBackup} from '../lib/backup-store.ts';
import {buildRestoreSql} from '../lib/backup-contract.mjs';

const personal={sql:'1=1',params:[]};
const term='Learn to use range and iterators';
const privateNote='OWNER PRIVATE CANARY just for my notes';
const editedDraft=()=>makeInitialNotebookProfile(term,'Starting self-study').text+'\n'+privateNote;
function seed(db,id,owner,goal='old ordinary goal', extra={}){
  db.sqlite.exec('INSERT OR IGNORE INTO notebook_profile_storage_gate VALUES(1,1)');
  const {scope='supplemental',sensitivity='normal',status='active',createdBy=owner}=extra;
  db.sqlite.prepare("INSERT OR IGNORE INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner','active',1)").run(owner,owner+'@example.test');
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,source_scope,
    source_scope_review_pending,created_by,created_at,updated_at)
    VALUES(?,?,?,?,'skill',?,?,?,0,?,'t','t')`).run(id,owner,id,goal,status,sensitivity,scope,createdBy);
}

test('initial draft keeps AI goals and labels level as unverified, private areas remain outside authoring',()=>{
  const draft=makeInitialNotebookProfile(term,'Starting self-study');
  assert.match(draft.text,/Mục tiêu học:[\s\S]+Trình độ hiện tại:[\s\S]+chưa xác minh:[\s\S]+Đánh giá gần đây:[\s\S]+Lưu ý riêng:/u);
  assert.equal(draft.guidance,term);
  const revised=editCanonicalNotebookProfile(editedDraft(),draft.autoAssessment,true);
  assert.equal(revised.guidance,term);
  assert.equal(revised.autoAssessment,draft.autoAssessment);
  assert.equal(makeInitialNotebookProfile('',null),null);
  const overridden=editCanonicalNotebookProfile(editedDraft().replace(draft.autoAssessment,'Đánh giá gần đây:\nMy own assessment'),draft.autoAssessment,true);
  assert.equal(overridden.autoAssessment,'');
  assert.equal(patchCanonicalAssessment({text:overridden.text,block:null,guidance:term,privateLayout:true},'irrelevant'),null);
});

test('same canonical edit endpoint, owner only; old workers/inventory get goal projection and cannot overwrite private profile', async t=>{
  const db=memoryDb({through:'0097'});t.after(()=>db.sqlite.close());
  seed(db,'one','owner');seed(db,'two','peer');
  const initial=await subjectWithRoadmap(db,'owner','one');
  await updateSubject(db,'owner','one',{revision:initial.subject.revision,goal:editedDraft()},new Date(),personal);
  const subject=()=>db.sqlite.prepare("SELECT goal,profile_text,profile_private_layout,revision FROM subjects WHERE id='one'").get();
  assert.equal(subject().goal,term);
  assert.equal(subject().profile_text,editedDraft());
  assert.equal((await subjectWithRoadmap(db,'owner','one',personal)).subject.goal,editedDraft());
  assert.equal((await subjectWithRoadmap(db,'owner','one')).subject.goal,term);
  assert.equal((await listSubjects(db,'owner'))[0].goal,term);
  const delegated=()=>updateSubject(db,'owner','one',{revision:subject().revision,goal:'delegated edit'});
  await assert.rejects(delegated(),e=>e.status===403);
  const revoked=()=>updateSubject(db,'owner','one',{revision:subject().revision,goal:editedDraft()+' stale'},
    new Date(),{sql:'0',params:[]});
  await assert.rejects(revoked(),e=>e.status===409);
  assert.equal(subject().profile_text,editedDraft(), 'revoked after preflight cannot write');

  await assert.rejects(subjectWithRoadmap(db,'peer','one'),e=>e.status===404);
  await assert.rejects(updateSubject(db,'peer','one',{revision:subject().revision,goal:'foreign'}),e=>e.status===404);
  assert.equal((await subjectWithRoadmap(db,'peer','two')).subject.goal,'old ordinary goal');
  assert.doesNotMatch(JSON.stringify(await inventory(db)),/OWNER PRIVATE CANARY|Đánh giá gần đây/);
  assert.throws(()=>db.sqlite.exec("UPDATE subjects SET goal='old writer' WHERE id='one'"),/current edit route/);
  const old=subject().revision;
  await updateSubject(db,'owner','one',{revision:old,goal:privateNote},new Date(),personal); // labels accidentally removed
  await updateSubject(db,'owner','one',{revision:subject().revision,goal:privateNote+' edited'},new Date(),personal);
  assert.equal(subject().goal,'','a pinned private layout without headings is local-only across edits');
  assert.equal(subject().profile_private_layout,1);
  await assert.rejects(updateSubject(db,'owner','one',{revision:old,goal:'stale manual save'}),e=>e.status===409);
  await updateSubject(db,'owner','one',{revision:subject().revision,goal:''},new Date(),personal);
  assert.equal((await subjectWithRoadmap(db,'owner','one')).subject.goal,'');
  assert.equal(subject().goal,'');
});

test('canonical backup keeps the private document but restore refuses to reintroduce a stale private projection',async t=>{
  const db=memoryDb({through:'0097'});t.after(()=>db.sqlite.close());
  seed(db,'one','owner');
  await updateSubject(db,'owner','one',{revision:0,goal:editedDraft()},new Date(),personal);
  const snapshot=await createBackup(db,'owner',new Date('2026-12-20'));
  snapshot.tables.subjects[0].goal=privateNote; // Simulates stale incompatible publisher projection.
  const restored=memoryDb({through:'0097'});t.after(()=>restored.sqlite.close());
  restored.sqlite.exec("INSERT INTO user(id,name,email,role,status,updated_at) VALUES('owner','Demo','restore@example.test','learner','active',1)");
  restored.sqlite.exec(buildRestoreSql(snapshot));
  assert.equal((await subjectWithRoadmap(restored,'owner','one',personal)).subject.goal,editedDraft());
  assert.doesNotMatch(JSON.stringify(await inventory(restored)),/OWNER PRIVATE CANARY/);
});

test('automatic assessment ownership must match the unique exact block boundary, not a quoted occurrence or duplicate heading',()=>{
  const draft=makeInitialNotebookProfile(term,'Self reported');
  const spec={guidance:term,block:draft.autoAssessment,privateLayout:true};
  const duplicate=draft.text+'\n\n## Đánh giá gần đây:\nMy own private note.';
  assert.equal(patchCanonicalAssessment({...spec,text:duplicate},'Fresh evidence'),null);
  const quoted=draft.text+'\n\nWords about '+draft.autoAssessment;
  const next=patchCanonicalAssessment({...spec,text:quoted},'Fresh evidence');
  assert.match(next.text,/Đánh giá gần đây:\nFresh evidence/);
  assert.ok(next.text.endsWith('Words about '+draft.autoAssessment),'quoted text untouched');
  assert.equal(editCanonicalNotebookProfile(draft.text.replace(draft.autoAssessment,''),draft.autoAssessment,true).autoAssessment,'');
});

test('the owner projection capability excludes cross-user, delegated query, stale expected viewer, and shared household',async t=>{
  const {canonicalProfileAccess}=await import('../lib/subjects/canonical-profile-access.ts');
  const db=memoryDb({through:'0097'});t.after(()=>db.sqlite.close());
  const req=(owner='owner',query='')=>new Request('https://learn.invalid/book'+query,{headers:{'X-LH-Profile':owner}});
  const direct={id:'owner',role:'learner'};
  assert.deepEqual(await canonicalProfileAccess(db,{},req(),direct,'owner'),personal);
  assert.equal(await canonicalProfileAccess(db,{},req(),direct,'someone-else'),null);
  assert.equal(await canonicalProfileAccess(db,{},req('owner','?learner=owner'),direct,'owner'),null);
  assert.equal(await canonicalProfileAccess(db,{},req('stale'),direct,'owner'),null);
  assert.equal(await canonicalProfileAccess(db,{},req(),{...direct,role:'admin',profileMode:true},'owner'),null);
  assert.equal(await canonicalProfileAccess(db,{},req(),{...direct,profileMode:true},'owner'),null);
});

test('delegated legacy edits cannot inject private assessments, including case or Markdown variants',async t=>{
  const db=memoryDb({through:'0097'});t.after(()=>db.sqlite.close());
  seed(db,'legacy','owner','safe earlier lesson aim');
  for(const heading of ['Đánh giá gần đây:','ĐÁNH GIÁ GẦN ĐÂY:','  ## Đánh giá gần đây :','lưu ý riêng:']){
    const goal='ordinary goal\n\n'+heading+'\nNOT OWNER ENTERED';
    await assert.rejects(updateSubject(db,'owner','legacy',{revision:0,goal}),e=>e.status===403);
  }
  assert.equal((await subjectWithRoadmap(db,'owner','legacy',personal)).subject.goal,'safe earlier lesson aim');
  const legit='Mục tiêu học:\nGoal\n\nĐÁNH GIÁ GẦN ĐÂY:\nOWN_OWNER_NOTE';
  const after=await updateSubject(db,'owner','legacy',{revision:0,goal:legit},new Date(),personal);
  assert.equal(after.goal,legit);
  assert.equal((await subjectWithRoadmap(db,'owner','legacy')).subject.goal,'Goal');
  assert.doesNotMatch(JSON.stringify(await inventory(db)),/OWN_OWNER_NOTE|NOT OWNER ENTERED/);
});

test('additive storage gate starts off; no old-reader overlap can pick up new private rows before approval',async t=>{
  const db=memoryDb({through:'0097'});t.after(()=>db.sqlite.close());
  seed(db,'one','owner');db.sqlite.exec('DELETE FROM notebook_profile_storage_gate');
  const plain=await updateSubject(db,'owner','one',{revision:0,goal:'ordinary pre-cutover learning goal'},new Date(),personal);
  assert.equal(plain.goal,'ordinary pre-cutover learning goal');
  await assert.rejects(updateSubject(db,'owner','one',{revision:1,goal:editedDraft()},new Date(),personal),e=>e.code==='profile_admission_off');
  const legacy=db.sqlite.prepare("SELECT * FROM subjects WHERE id='one'").get();
  assert.equal(legacy.profile_text,null);
  assert.equal(legacy.profile_auto_assessment,null);
  assert.equal(legacy.profile_private_layout,0);
});
