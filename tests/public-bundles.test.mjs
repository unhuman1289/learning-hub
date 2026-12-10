import {test} from 'node:test';
import assert from 'node:assert/strict';
import {countNotebookKnowledgeCoverage, contextExcerpt, jobKnowledgeAllowedSql, notebookKnowledgeCoverage, publishPublicBundle, readExcerptSources, rollback, upsertSource, stage} from '../lib/knowledge/service.ts';
import {publicBundles, bundlePrincipal} from '../lib/knowledge/public-bundles.ts';
import {bundleGrantProfiles,bundleOwnerSetup,requireBundleOwner,setBundleGrant,setBundleUsePaused} from '../lib/knowledge/public-bundle-owner.ts';
import {sha256Hex} from '../lib/hash.ts';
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
  assert.equal(row.topic_key,null,'old worker has no matching topic or notebook key');
  book('future-a','member-a'); book('future-b','member-b');
  assert.equal(await notebookKnowledgeCoverage(db,'member-a','future-a'),'needs-owner-approval');
  assert.equal(await contextExcerpt(db,{subjectId:'future-a',learnerId:'member-a',query}),undefined);
  await setBundleGrant(db,'owner-admin','member-a',true);
  await setBundleGrant(db,'owner-admin','member-b',true);
  for(const [subjectId,learnerId] of [['future-a','member-a'],['future-b','member-b']]){
    assert.equal(await notebookKnowledgeCoverage(db,learnerId,subjectId),'shared-topic-linked');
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
  await setBundleGrant(db,'owner-admin','member-a',true);
  await setBundleGrant(db,'owner-admin','member-b',true);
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
  await setBundleGrant(db,'owner-admin','member-a',true);
  assert.ok(await contextExcerpt(db,{subjectId:'roll-back',learnerId:'member-a',query}));
  await rollback(db,{clientId:'admin:owner-admin'},previous.seq,'Demo rollback');
  assert.equal(await contextExcerpt(db,{subjectId:'roll-back',learnerId:'member-a',query}),undefined);
  assert.equal((await publishPublicBundle(db,catalog,'owner-admin')).status,'active');
  const excerpt=await contextExcerpt(db,{subjectId:'roll-back',learnerId:'member-a',query});
  assert.equal(new Set(excerpt.notes.map(x=>x.sourceId)).size,1);
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_versions WHERE status='active'").get().n,1);
});


test('parallel approvals of different packs close only stale drafts and rebase; identical approvals do not duplicate',async t=>{
  const {db,sql}=fixtures(t);
  const a=await publishPublicBundle(db,'rust-control-flow-r1','owner-admin');
  const unrelated=await stage(db,{clientId:'external-operator'},'Keep the separate draft intact');
  const ids=[catalog,'german-daily-practice-r1','mandarin-hsk-one-r1'];
  const results=await Promise.all(ids.map(id=>publishPublicBundle(db,id,'owner-admin')));
  assert.ok(results.every(result=>result.status==='active'));
  assert.ok(results.every(result=>result.seq>a.seq));
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_versions WHERE status='staged' AND created_by LIKE 'reviewed-public:%'").get().n,0);
  assert.equal(sql.prepare("SELECT status FROM knowledge_versions WHERE id=?").get(unrelated.id).status,'staged');
  assert.ok(sql.prepare("SELECT count(*) n FROM knowledge_versions WHERE status='failed' AND check_report LIKE '%parent-changed%'").get().n>=1);
  const same=await Promise.all(Array.from({length:3},()=>publishPublicBundle(db,'english-present-simple-r1','owner-admin')));
  assert.equal(new Set(same.map(x=>x.seq)).size,1);
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_sources WHERE created_by='reviewed-public:english-present-simple-r1'").get().n,1);
});

test('same-topic catalog availability is not reported as question-level relevance',async t=>{
  const {db,book}=fixtures(t);
  book('family-mandarin','member-a',{topic:'zh-hsk'});
  await setBundleGrant(db,'owner-admin','member-a',true);
  await publishPublicBundle(db,'mandarin-hsk-one-r1','owner-admin');
  assert.equal(await notebookKnowledgeCoverage(db,'member-a','family-mandarin'),'shared-topic-linked');
  const get=(query)=>contextExcerpt(db,{subjectId:'family-mandarin',learnerId:'member-a',query});
  assert.equal(await get('Tiếng Trung Giao tiếp với người nhà'),undefined,'never force unrelated notes');
  assert.ok((await get('HSK nghe đọc'))?.notes.length);
});

test('owner proof fails closed with no binding, wrong account, learner, missing household PIN or wrong proof',async t=>{
  const {db,sql}=fixtures(t);
  const ownerId='owner-admin', proof='decafbad'.repeat(8), unrelatedProof='cafe1234'.repeat(8);
  const binding=JSON.stringify({ownerId,sha256:await sha256Hex(proof)});
  const user={id:ownerId,status:'active',role:'admin',profileMode:true};
  const rejects=(viewer,configuration,submitted)=>assert.rejects(requireBundleOwner(db,viewer,configuration,submitted),error=>error.status===403);
  await rejects(user,undefined,proof);
  await rejects(user,binding,proof);
  assert.equal(await bundleOwnerSetup(db,user,binding),null);
  sql.prepare("INSERT INTO household_settings VALUES(1,?,'t')").run('a'.repeat(64));
  await rejects(user,'{}',proof);
  await rejects({...user,id:'other-admin'},binding,proof);
  await rejects({...user,role:'learner'},binding,proof);
  await rejects({...user,status:'disabled'},binding,proof);
  await rejects(user,binding,unrelatedProof);
  await requireBundleOwner(db,user,binding,proof);
  assert.ok((await bundleGrantProfiles(db)).length);
  for(const id of ['minor','guarded','no-setting','disabled','nonexistent'])
    await assert.rejects(setBundleGrant(db,ownerId,id,true),error=>error.status===422);
  assert.equal(sql.prepare("SELECT count(*) n FROM reviewed_public_source_grants").get().n,0);
  assert.deepEqual(await setBundleGrant(db,ownerId,'member-a',true),{approved:true});
  assert.deepEqual(await setBundleGrant(db,ownerId,'member-a',false),{approved:false});
  assert.ok((await bundleGrantProfiles(db)).some(x=>x.id==='member-a'&&x.approved===0));
});

test('the first catalog version can stop and resume without a previous version; revocation blocks queued use',async t=>{
  const {db,sql,book}=fixtures(t);
  book('first-book','member-a');
  book('unapproved','member-b');
  const first=await publishPublicBundle(db,catalog,'owner-admin');
  assert.equal(first.status,'active');
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_versions").get().n,1);
  await setBundleGrant(db,'owner-admin','member-a',true);
  const get=(subjectId,learnerId)=>contextExcerpt(db,{subjectId,learnerId,query});
  const excerpt=await get('first-book','member-a');
  assert.ok(excerpt?.notes.length);
  const dependency=sql.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed
    FROM (SELECT ? AS context_snapshot,'first-book' AS subject_id,'member-a' AS learner_id,'plan' AS kind) AS ai_jobs`);
  const frozen=JSON.stringify({subjects:[{subjectId:'first-book',sourceScope:'supplemental'}],knowledge:excerpt});
  assert.equal(dependency.get(frozen).allowed,1);
  assert.equal(await get('unapproved','member-b'),undefined);
  await setBundleUsePaused(db,'owner-admin',true);
  assert.equal(await get('first-book','member-a'),undefined);
  assert.equal(await notebookKnowledgeCoverage(db,'member-a','first-book'),'public-sources-paused');
  assert.equal(dependency.get(frozen).allowed,0);
  assert.deepEqual(await readExcerptSources(db,excerpt,'first-book'),[]);
  await setBundleUsePaused(db,'owner-admin',false);
  assert.ok((await get('first-book','member-a'))?.notes.length);
  await setBundleGrant(db,'owner-admin','member-a',false);
  assert.equal(dependency.get(frozen).allowed,0);
  assert.equal(await notebookKnowledgeCoverage(db,'member-a','first-book'),'needs-owner-approval');
});

test('actual Workerd D1 activates fixed sources, scopes current/future books, blocks pending jobs on stop',async t=>{
  const {Miniflare}=await import('miniflare');
  const {sql}=fixtures(t);
  const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
    d1Databases:{DB:'synthetic-reviewed-bundles'},compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat']});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const definitions=sql.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await db.batch(definitions.map(row=>db.prepare(row.sql)));
  await db.batch([
    db.prepare(`INSERT INTO user(id,name,email,role,status,updated_at) VALUES
      ('member','Demo','member@example.test','learner','active',1),('other','Demo','other@example.test','learner','active',1)`),
    db.prepare(`INSERT INTO learner_settings(user_id,updated,role) VALUES('member','t','adult'),('other','t','adult')`),
  ]);
  assert.equal((await publishPublicBundle(db,catalog,'owner-admin')).status,'active');
  await setBundleGrant(db,'owner-admin','member',true);
  await db.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,topic_key,source_scope,
    source_scope_review_pending,created_by,created_at,updated_at) VALUES
    ('future','member','Python','for range','skill','active','normal','python','supplemental',0,'member','t','t'),
    ('unapproved','other','Python','for range','skill','active','normal','python','supplemental',0,'other','t','t')`).run();
  const excerpt=await contextExcerpt(db,{subjectId:'future',learnerId:'member',query});
  assert.equal((await readExcerptSources(db,excerpt,'future')).length,1);
  assert.deepEqual(await readExcerptSources(db,excerpt),[],'no unscoped managed-source read');
  assert.equal(await contextExcerpt(db,{subjectId:'unapproved',learnerId:'other',query}),undefined);
  assert.deepEqual((await countNotebookKnowledgeCoverage(db)).sort((a,b)=>a.status.localeCompare(b.status)),[
    {status:'needs-owner-approval',books:1},{status:'shared-topic-linked',books:1},
  ]);
  const context=JSON.stringify({subjects:[{subjectId:'future',sourceScope:'supplemental'}],knowledge:excerpt});
  const guard=()=>db.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed
    FROM (SELECT ? AS context_snapshot,'future' AS subject_id,'member' AS learner_id,'plan' AS kind) AS ai_jobs`).bind(context).first();
  assert.equal((await guard()).allowed,1);
  await setBundleUsePaused(db,'owner-admin',true);
  assert.equal((await guard()).allowed,0);
  assert.equal(await contextExcerpt(db,{subjectId:'future',learnerId:'member',query}),undefined);
});
