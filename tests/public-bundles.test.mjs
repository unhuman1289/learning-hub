import {test} from 'node:test';
import assert from 'node:assert/strict';
import {countNotebookKnowledgeCoverage, contextExcerpt, jobKnowledgeAllowedSql, notebookKnowledgeCoverage, publishPublicBundle, readExcerptSources, rollback, upsertSource, stage} from '../lib/knowledge/service.ts';
import {publicBundles, bundlePrincipal} from '../lib/knowledge/public-bundles.ts';
import {knowledgePreview} from '../lib/knowledge/preview.ts';
import {memoryDb} from './d1-adapter.mjs';

function fixtures(t) {
  const db=memoryDb({through:'0056'}); t.after(()=>db.sqlite.close());
  const sql=db.sqlite;
  const person=sql.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner',?,1)");
  const settings=sql.prepare("INSERT INTO learner_settings(user_id,updated,role) VALUES(?,'t',?)");
  for(const [id,role,status='active'] of [
    ['member-a','adult'],['member-b','adult'],['guarded','adult'],['minor','child'],['disabled','adult','disabled'],['no-setting',null],
  ]){ person.run(id,id+'@example.test',status); if(role)settings.run(id,role); }
  sql.exec("INSERT INTO guardians(learner_id,guardian_id,created_by,created_at) VALUES('guarded','member-a','member-a','t')");
  const insert=sql.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,topic_key,source_scope,
    source_scope_review_pending,created_by,created_at,updated_at) VALUES(?,?,?,'PRIVATE_CANARY','skill',?,?,?,?,?,'member-a','t','t')`);
  function book(id,owner,{topic='python',scope='supplemental',pending=0,sensitivity='normal',state='active'}={}) {
    insert.run(id,owner,'PRIVATE_CANARY'+id,state,sensitivity,topic,scope,pending);
  }
  return {db,sql,book};
}
const catalog='python-control-flow-r1';
const query='Python for range break';

test('approved public catalog publication is fixed, audited, and idempotent without any current same-topic book',async t=>{
  const {db,sql,book}=fixtures(t);
  const first=await publishPublicBundle(db,catalog,'owner-admin');
  assert.equal(first.status,'active');
  assert.deepEqual(first.report,{checked:1,failed:[]});
  const replay=await publishPublicBundle(db,catalog,'owner-admin');
  assert.deepEqual(replay,{status:'already-active',seq:first.seq});
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_sources").get().n,1);
  assert.match(sql.prepare("SELECT reason FROM knowledge_versions WHERE status='active'").get().reason,/owner-admin/);
  const row=sql.prepare("SELECT subject_id,topic_key FROM knowledge_links LIMIT 1").get();
  assert.equal(row.subject_id,null);
  assert.equal(row.topic_key,'python');
  book('future-a','member-a'); book('future-b','member-b');
  for(const [subjectId,learnerId] of [['future-a','member-a'],['future-b','member-b']]){
    assert.equal(await notebookKnowledgeCoverage(db,learnerId,subjectId),'shared-source');
    const excerpt=await contextExcerpt(db,{subjectId,learnerId,query});
    assert.ok(excerpt?.notes.length);
    assert.deepEqual((await readExcerptSources(db,excerpt,subjectId)).map(s=>s.url),[publicBundles[catalog].source.url]);
  }
  assert.equal(await contextExcerpt(db,{subjectId:'future-a',learnerId:'member-b',query}),undefined);
  assert.equal(await notebookKnowledgeCoverage(db,'member-b','future-a'),null);
  assert.deepEqual(await knowledgePreview(db),{topics:[]},'Sunday broker unchanged');
});

test('managed sources are absent for strict, private, guardian, child, unknown and implicit scopes',async t=>{
  const {db,sql,book}=fixtures(t);
  await publishPublicBundle(db,catalog,'owner-admin');
  const cases=[
    ['strict','member-a',{scope:'notebook'},'needs-owned-source'],
    ['pending','member-a',{pending:1},'needs-owned-source'],
    ['clinical','member-a',{sensitivity:'clinical'},'needs-owned-source'],
    ['guardians','guarded',{},'needs-owned-source'],
    ['minor-a','minor',{},'needs-owned-source'],
    ['unverified-role','no-setting',{},'needs-owned-source'],
    ['missing-topic','member-a',{topic:null},'needs-topic'],
    ['unknown-topic','member-a',{topic:'custom:private'},'needs-topic'],
    ['no-source','member-a',{topic:'de-cefr'},'needs-public-source'],
    
    ['inactive','member-b',{state:'paused'},null],
  ];
  for (const [subjectId,learnerId,params,status] of cases){
    book(subjectId,learnerId,params);
    assert.equal(await notebookKnowledgeCoverage(db,learnerId,subjectId),status,subjectId);
    assert.equal(await contextExcerpt(db,{subjectId,learnerId,query}),undefined,subjectId);
  }
  book('eligible','member-a',{scope:null});
  const before=await contextExcerpt(db,{subjectId:'eligible',learnerId:'member-a',query});
  assert.ok(before?.notes.length);
  const dependency=sql.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed
    FROM (SELECT ? AS context_snapshot,'eligible' AS subject_id,'member-a' AS learner_id,'plan' AS kind) AS ai_jobs`);
  const context=JSON.stringify({subjects:[{subjectId:'eligible',sourceScope:'supplemental'}],knowledge:before});
  assert.equal(dependency.get(context).allowed,1);
  sql.prepare("UPDATE subjects SET source_scope='notebook' WHERE id='eligible'").run();
  assert.equal(dependency.get(context).allowed,0,'do not dispatch or save from a withdrawn managed source');
  assert.deepEqual(await readExcerptSources(db,before,'eligible'),[]);
  assert.equal(await contextExcerpt(db,{subjectId:'eligible',learnerId:'member-a',query}),undefined);
  const counts=await countNotebookKnowledgeCoverage(db);
  assert.equal(counts.reduce((sum,row)=>sum+row.books,0),cases.length);
  assert.equal(/PRIVATE_CANARY|member-a/.test(JSON.stringify(counts)),false);
});

test('approval cannot inject a different URL, target a subject, or edit the catalog notes',async t=>{
  const {db,book}=fixtures(t);book('book-a','member-a');
  const principal={clientId:bundlePrincipal(catalog)};
  const draft=await stage(db,principal,'Demo approved-source validation');
  const stored=publicBundles[catalog];
  const base={versionId:draft.id,clientChangeId:'invalid-source',source:stored.source,notes:stored.notes,links:[{topicKey:stored.topicKey}]};
  for(const edit of [
    {source:{...stored.source,url:'https://example.test/spoof'}},
    {links:[{topicKey:stored.topicKey,subjectId:'book-a'}]},
    {notes:[{heading:'Other source',body:'Other text'}]},
  ])await assert.rejects(upsertSource(db,principal,{...base,...edit}),e=>e.status===422);
  assert.equal((await publishPublicBundle(db,'rust-control-flow-r1','owner-admin')).status,'active');
});

test('all fixed catalog entries activate and persist only public source links',async t=>{
  const {db,sql}=fixtures(t);
  for(const id of Object.keys(publicBundles))
    assert.equal((await publishPublicBundle(db,id,'owner-admin')).status,'active',id);
  assert.equal(sql.prepare('SELECT count(*) n FROM knowledge_sources').get().n,Object.keys(publicBundles).length);
  assert.equal(sql.prepare('SELECT count(*) n FROM knowledge_links WHERE subject_id IS NOT NULL').get().n,0);
});


test('rollback removes the bundle from retrieval and explicit re-approval makes one visible entry',async t=>{
  const {db,sql,book}=fixtures(t);
  const previous=await publishPublicBundle(db,'rust-control-flow-r1','owner-admin');
  const current=await publishPublicBundle(db,catalog,'owner-admin');
  assert.equal(current.status,'active');
  book('roll-back','member-a');
  assert.ok(await contextExcerpt(db,{subjectId:'roll-back',learnerId:'member-a',query}));
  await rollback(db,{clientId:'admin:owner-admin'},previous.seq,'Demo rollback');
  assert.equal(await contextExcerpt(db,{subjectId:'roll-back',learnerId:'member-a',query}),undefined);
  assert.equal((await publishPublicBundle(db,catalog,'owner-admin')).status,'active');
  const excerpt=await contextExcerpt(db,{subjectId:'roll-back',learnerId:'member-a',query});
  assert.equal(new Set(excerpt.notes.map(x=>x.sourceId)).size,1);
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_versions WHERE status='active'").get().n,1);
});
