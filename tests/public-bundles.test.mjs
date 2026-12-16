import {test} from 'node:test';
import assert from 'node:assert/strict';
import {countNotebookKnowledgeCoverage, contextExcerpt, jobKnowledgeAllowedSql, notebookKnowledgeCoverage, publishPublicBundle, readExcerptSources, rollback, scoreNotes, upsertSource, stage} from '../lib/knowledge/service.ts';
import {publicBundles, publicBundleIds, publicSharedBundleIds, publicEditionRotationOnly, bundlePrincipal, publicReferenceId} from '../lib/knowledge/public-bundles.ts';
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

test('scoreNotes searches the term index with and without a managed focus match', async t => {
  const {db} = fixtures(t);
  const explain = {prepare: sql => db.prepare('EXPLAIN QUERY PLAN ' + sql)};
  for (const query of ['Python said something', 'Python for range']) {
    const plan = await scoreNotes(explain, query, 'b1', 1, 5, undefined, 'member-a');
    const termAccess = plan.map(row => row.detail).filter(detail => /^(SEARCH|SCAN) t\b/.test(detail));
    t.diagnostic(query + ' — ' + termAccess.join(', '));
    assert.equal(termAccess.length, 1);
    assert.match(termAccess[0], /^SEARCH t USING (?:COVERING )?INDEX .*\(term=\?\)/);
  }
});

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
  for(const [subjectId,learnerId] of [['future-a','member-a'],['future-b','member-b']]){
    assert.equal(await notebookKnowledgeCoverage(db,learnerId,subjectId),'public-reference-default');
    const excerpt=await contextExcerpt(db,{subjectId,learnerId,query});
    assert.ok(excerpt?.notes.length);
    assert.ok(excerpt.notes.every(note=>note.sourceId===publicReferenceId(catalog)),'new context uses the fixed in-process copy');
    assert.deepEqual((await readExcerptSources(db,excerpt,subjectId)).map(s=>s.url),[publicBundles[catalog].source.url]);
  }
  assert.equal(sql.prepare('SELECT count(*) n FROM reviewed_public_source_grants').get().n,0,'no approval rows');
  assert.equal(await contextExcerpt(db,{subjectId:'future-a',learnerId:'member-b',query}),undefined);
  assert.equal(await notebookKnowledgeCoverage(db,'member-b','future-a'),null);
  assert.deepEqual(await knowledgePreview(db),{topics:[]},'Sunday broker unchanged');
});

test('references are absent for strict, pending, private, unknown and inactive scopes; age and role are not consulted',async t=>{
  const {db,sql,book}=fixtures(t);
  await publishPublicBundle(db,catalog,'owner-admin');
  for(const [id,learner] of [['guardians','guarded'],['minor-a','minor'],['unverified-role','no-setting']]){
    book(id,learner);
    assert.equal(await notebookKnowledgeCoverage(db,learner,id),'public-reference-default',id);
    assert.ok((await contextExcerpt(db,{subjectId:id,learnerId:learner,query}))?.notes.length,id);
  }
  const cases=[
    ['strict','member-a',{scope:'notebook'},'needs-owned-source'],
    ['pending','member-a',{pending:1},'needs-owned-source'],
    ['clinical','member-a',{sensitivity:'clinical'},'needs-owned-source'],
    ['missing-topic','member-a',{topic:null},'needs-topic'],
    ['unknown-topic','member-a',{topic:'custom:private'},'needs-topic'],
    ['no-catalog-topic','member-a',{topic:'vn-gdpt-toan-7'},'needs-public-source'],
    ['german-topic','member-a',{topic:'de-cefr'},'public-reference-default'],
    ['inactive','member-b',{state:'paused'},null],
    ['archived','member-b',{state:'archived'},null],
    ['disabled-user','disabled',{},null],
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
  assert.equal(counts.reduce((sum,row)=>sum+row.books,0),cases.filter(row=>row[3]!==null).length+4,'active books of active profiles only (plus three role books and one eligible book)');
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

test('shared catalogue entries activate; rotation-only entries reject legacy publication',async t=>{
  const {db,sql}=fixtures(t);
  for(const id of publicSharedBundleIds)
    assert.equal((await publishPublicBundle(db,id,'owner-admin')).status,'active',id);
  for(const id of publicBundleIds.filter(publicEditionRotationOnly))
    await assert.rejects(publishPublicBundle(db,id,'owner-admin'),error=>error.status===422);
  assert.equal(sql.prepare('SELECT count(*) n FROM knowledge_sources').get().n,publicSharedBundleIds.length);
  assert.equal(sql.prepare('SELECT count(*) n FROM knowledge_links WHERE subject_id IS NOT NULL').get().n,0);
});


test('Knowledge rollback keeps its stored-copy guard and never duplicates the default reference',async t=>{
  const {db,sql,book}=fixtures(t);
  const previous=await publishPublicBundle(db,'rust-control-flow-r1','owner-admin');
  const current=await publishPublicBundle(db,catalog,'owner-admin');
  assert.equal(current.status,'active');
  book('roll-back','member-a');
  await setBundleGrant(db,'owner-admin','member-a',false);
  await setBundleGrant(db,'owner-admin','member-a',true);
  const first=await contextExcerpt(db,{subjectId:'roll-back',learnerId:'member-a',query});
  assert.deepEqual([...new Set(first.notes.map(x=>x.sourceId))],[publicReferenceId(catalog)]);
  await rollback(db,{clientId:'admin:owner-admin'},previous.seq,'Demo rollback');
  const logSize=sql.prepare("SELECT count(*) n FROM knowledge_changes WHERE action='rollback'").get().n;
  await assert.rejects(rollback(db,{clientId:'admin:unrelated'},current.seq,'Legacy admin restore'),error=>error.status===409);
  assert.equal(sql.prepare("SELECT seq FROM knowledge_versions WHERE status='active'").get().seq,previous.seq);
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_changes WHERE action='rollback'").get().n,logSize);
  const after=await contextExcerpt(db,{subjectId:'roll-back',learnerId:'member-a',query});
  assert.deepEqual(after.notes,first.notes.map(note=>note),'fixed copy is independent of Knowledge history');
  assert.equal(after.versionSeq,previous.seq);
  assert.equal((await publishPublicBundle(db,catalog,'owner-admin')).status,'active');
  const excerpt=await contextExcerpt(db,{subjectId:'roll-back',learnerId:'member-a',query});
  assert.equal(new Set(excerpt.notes.map(x=>x.sourceId)).size,1);
  assert.equal(new Set(excerpt.notes.map(x=>x.heading)).size,excerpt.notes.length,'stored and fixed copies never both appear');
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
  assert.equal(await notebookKnowledgeCoverage(db,'member-a','family-mandarin'),'public-reference-default');
  const get=(query)=>contextExcerpt(db,{subjectId:'family-mandarin',learnerId:'member-a',query});
  for(const query of ['Tiếng Trung Giao tiếp với người nhà','Tiếng Trung: gọi cơm và đặt bàn tại nhà hàng',
    'HSK 1: gọi cơm và đặt bàn tại nhà hàng','在餐馆点菜和订座','HSK 12 exam format'])
    assert.equal(await get(query),undefined,query);
  for(const query of ['HSK nghe đọc','Cấu trúc đề HSK 1','ôn cau truc de HSK 1',
    'HSK 1 exam format','我想了解汉语水平考试一级题型','想練習漢語水平考試一級題型','了解 HSK一级题型'])
    assert.ok((await get(query))?.notes.length,query);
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
  assert.ok((await bundleGrantProfiles(db)).every(row=>row.optedOut===0),'every active profile starts on the default');
  assert.ok(!(await bundleGrantProfiles(db)).some(row=>row.id==='disabled'));
  for(const enabled of [true,false])
    await assert.rejects(setBundleGrant(db,ownerId,'nonexistent',enabled),error=>error.status===422);
  for(const id of ['minor','guarded','no-setting'])
    assert.deepEqual(await setBundleGrant(db,ownerId,id,true),{optedOut:false},'restore never needs age or consent evidence');
  assert.equal(sql.prepare("SELECT count(*) n FROM reviewed_public_source_grants").get().n,0,'restore writes nothing');
  assert.deepEqual(await setBundleGrant(db,ownerId,'member-a',false),{optedOut:true});
  assert.deepEqual(await setBundleGrant(db,ownerId,'minor',false),{optedOut:true});
  assert.deepEqual(sql.prepare("SELECT learner_id,approved FROM reviewed_public_source_grants ORDER BY learner_id").all().map(row=>({...row})),
    [{learner_id:'member-a',approved:0},{learner_id:'minor',approved:0}]);
  assert.ok((await bundleGrantProfiles(db)).some(x=>x.id==='member-a'&&x.optedOut===1));
  assert.deepEqual(await setBundleGrant(db,ownerId,'member-a',true),{optedOut:false});
  assert.equal(sql.prepare("SELECT count(*) n FROM reviewed_public_source_grants WHERE approved=1").get().n,0,'never an approval row');
});

test('without any Knowledge version the default lane stops, resumes and honors a profile stop for queued use',async t=>{
  const {db,sql,book}=fixtures(t);
  book('first-book','member-a');
  book('other-book','member-b');
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_versions").get().n,0);
  const get=(subjectId,learnerId)=>contextExcerpt(db,{subjectId,learnerId,query});
  const excerpt=await get('first-book','member-a');
  assert.equal(excerpt.versionSeq,null);
  assert.ok(excerpt.notes.length);
  const dependency=sql.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed
    FROM (SELECT ? AS context_snapshot,'first-book' AS subject_id,'member-a' AS learner_id,'plan' AS kind) AS ai_jobs`);
  const frozen=JSON.stringify({subjects:[{subjectId:'first-book',sourceScope:'supplemental'}],knowledge:excerpt});
  assert.equal(dependency.get(frozen).allowed,1);
  assert.equal((await readExcerptSources(db,excerpt,'first-book')).length,1);
  assert.ok((await get('other-book','member-b'))?.notes.length);
  await setBundleUsePaused(db,'owner-admin',true);
  assert.equal(await get('first-book','member-a'),undefined);
  assert.equal(await notebookKnowledgeCoverage(db,'member-a','first-book'),'public-sources-paused');
  assert.equal(dependency.get(frozen).allowed,0);
  assert.deepEqual(await readExcerptSources(db,excerpt,'first-book'),[]);
  await setBundleUsePaused(db,'owner-admin',false);
  assert.ok((await get('first-book','member-a'))?.notes.length);
  await setBundleGrant(db,'owner-admin','member-a',false);
  assert.equal(dependency.get(frozen).allowed,0);
  assert.equal(await get('first-book','member-a'),undefined);
  assert.equal(await notebookKnowledgeCoverage(db,'member-a','first-book'),'public-sources-off');
  assert.ok((await get('other-book','member-b'))?.notes.length,'a stop is per profile');
  await setBundleGrant(db,'owner-admin','member-a',true);
  assert.equal(dependency.get(frozen).allowed,1);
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
  const previous=await publishPublicBundle(db,'rust-control-flow-r1','owner-admin');
  const pack=await publishPublicBundle(db,catalog,'owner-admin');
  assert.equal(pack.status,'active');
  await db.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,topic_key,source_scope,
    source_scope_review_pending,created_by,created_at,updated_at) VALUES
    ('future','member','Python','for range','skill','active','normal','python','supplemental',0,'member','t','t'),
    ('strict','other','Python','for range','skill','active','normal','python','notebook',0,'other','t','t')`).run();
  const excerpt=await contextExcerpt(db,{subjectId:'future',learnerId:'member',query});
  assert.equal((await readExcerptSources(db,excerpt,'future')).length,1);
  assert.deepEqual(await readExcerptSources(db,excerpt),[],'no unscoped managed-source read');
  assert.deepEqual(await readExcerptSources(db,excerpt,'strict'),[],'never opened for another notebook');
  assert.equal(await contextExcerpt(db,{subjectId:'strict',learnerId:'other',query}),undefined);
  assert.deepEqual((await countNotebookKnowledgeCoverage(db)).sort((a,b)=>a.status.localeCompare(b.status)),[
    {status:'needs-owned-source',books:1},{status:'public-reference-default',books:1},
  ]);
  const context=JSON.stringify({subjects:[{subjectId:'future',sourceScope:'supplemental'}],knowledge:excerpt});
  const guard=()=>db.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed
    FROM (SELECT ? AS context_snapshot,'future' AS subject_id,'member' AS learner_id,'plan' AS kind) AS ai_jobs`).bind(context).first();
  assert.equal((await guard()).allowed,1);
  await setBundleUsePaused(db,'owner-admin',true);
  assert.equal((await guard()).allowed,0);
  assert.equal(await contextExcerpt(db,{subjectId:'future',learnerId:'member',query}),undefined);
  await rollback(db,{clientId:'admin:owner-admin'},previous.seq,'Demo rollback');
  await assert.rejects(rollback(db,{clientId:'admin:unrelated'},pack.seq,'Restore from old admin'),error=>error.status===409);
  assert.equal((await db.prepare("SELECT seq FROM knowledge_versions WHERE status='active'").bind().first()).seq,previous.seq);
});


test('managed relevance matches focused German, English and programming notes without changing legacy ranking',async t=>{
  const {db,book,sql}=fixtures(t);
  book('german','member-a',{topic:'de-cefr'});
  book('english','member-a',{topic:'en-cefr'});
  book('python','member-a',{topic:'python'});
  const get=(subjectId,query)=>contextExcerpt(db,{subjectId,learnerId:'member-a',query});
  const headings=async (subject,query)=>(await get(subject,query))?.notes.map(note=>note.heading)??[];
  assert.deepEqual(await headings('german','Deutsch hören und nacherzählen'),['Deutsch hören und nacherzählen']);
  assert.deepEqual(await headings('german','Driving: Bus fahren'),['Deutsch für Alltag und Beruf']);
  assert.deepEqual(await headings('german','Das und der Beruf Fußball'),[]);
  assert.deepEqual(await headings('english','Ôn thì hiện tại đơn'),['Present simple: routines and general facts']);
  assert.deepEqual(await headings('english','The gift is present, and I want to order lunch'),[]);
  assert.deepEqual(await headings('english','simple preschool games'),[]);
  assert.deepEqual(await headings('python','Vòng lặp và range'),['Python: for, range và break']);
  assert.deepEqual(await headings('python','Python: elif'),['Python: if và elif']);
  assert.deepEqual(await headings('python','Python: arrange a list'),[]);
  const principal={clientId:'legacy-catalog'};
  const draft=await stage(db,principal,'Demo legacy note');
  const source={...publicBundles[catalog].source,url:'https://example.test/legacy',title:'Demo legacy note'};
  await upsertSource(db,principal,{versionId:draft.id,clientChangeId:'legacy',source,
    notes:[{heading:'Và',body:'Một ví dụ đơn giản.'}],links:[{subjectId:'python'}]});
  // A deliberately weak existing note must keep its exact legacy ranking.
  sql.prepare("UPDATE knowledge_versions SET status='active' WHERE id=?").run(draft.id);
  const legacy=await get('python','Python và cách gọi món');
  assert.deepEqual(legacy.notes.map(row=>[row.heading,row.score]),[['Và',3]]);
  const both=await get('python','Python và vòng lặp range');
  assert.deepEqual(both.notes.map(row=>[row.heading,row.score]),[['Và',3],['Python: for, range và break',3]],
    'a stored note keeps its place; the reference only fills a free slot');
  assert.deepEqual(await headings('german','Python for range break'),[],'other-topic phrases never cross notebooks');
});

test('ordinary admin rollback with the same managed sources remains allowed',async t=>{
  const {db,sql,book}=fixtures(t);
  book('ordinary-rollback','member-a');
  const pack=await publishPublicBundle(db,catalog,'owner-admin');
  const draft=await stage(db,{clientId:'legacy'},'Later routine version');
  sql.prepare("UPDATE knowledge_versions SET status='active' WHERE id=?").run(draft.id);
  await rollback(db,{clientId:'admin:unrelated'},pack.seq,'Routine rollback leaves approved sources as-is');
  assert.equal(sql.prepare("SELECT seq FROM knowledge_versions WHERE status='active'").get().seq,pack.seq);
  assert.ok((await contextExcerpt(db,{subjectId:'ordinary-rollback',learnerId:'member-a',query}))?.notes.length);
});
