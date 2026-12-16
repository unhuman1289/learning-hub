import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { memoryDb } from './d1-adapter.mjs';
import { licensedRotationBundles as entries, licensedRotationReviews as reviews } from '../lib/knowledge/public-licensed-rotation-catalogue.ts';
import { publicBundles, publicBundleFamily, publicBundleQueryMatches, publicSelectableBundleIds,
  publicSharedBundleIds, publicEditionRotationOnly } from '../lib/knowledge/public-bundles.ts';
import { contextExcerpt, selectedPublicEditions, selectedNotebookPublicEditions } from '../lib/knowledge/service.ts';
import { evaluateWeeklyRotations, planNotebookRotation } from '../lib/knowledge/weekly-rotation.ts';

const h=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const now=new Date('2026-12-20T03:10:00.000Z');
const ids=Object.keys(entries);
const packet=JSON.parse(readFileSync(new URL('../docs/ops/source-manifests/2026-12-16-python-rust.json',import.meta.url),'utf8'));

test('real edition receipts pin canonical version, immutable same-family parents, author attribution and aligned focus',()=>{
  assert.deepEqual(Object.keys(packet.receipt),ids);
  for(const id of ids) {
    const row=packet.receipt[id], bundle=entries[id], review=reviews[id];
    assert.equal(row.digest,h([id,bundle,review]));
    assert.equal(row.sourceUrl,bundle.source.url);
    assert.deepEqual([row.topic,row.versionLabel,row.retrievedAt],[bundle.topicKey,bundle.source.versionLabel,bundle.source.retrievedAt]);
    assert.ok(row.attribution);
    assert.ok(row.licenceFiles.every(url=>url.startsWith('https://')));
    if(row.predecessor!==null){
      assert.equal(publicBundleFamily(id),publicBundleFamily(row.predecessor.id));
      assert.equal(row.predecessor.exactDigest,h(publicBundles[row.predecessor.id]));
    }
    assert.ok(publicEditionRotationOnly(id));
    assert.ok(publicSelectableBundleIds.includes(id));
    assert.ok(!publicSharedBundleIds.includes(id));
    assert.ok(publicBundleQueryMatches(bundle.probe).some(match=>match.principal==='reviewed-public:'+id));
  }
  assert.match(packet.receipt['python-control-flow-r2'].licence,/Version 2.*0BSD/);
  const rust=packet.receipt['rust-control-flow-r2'];
  assert.equal(rust.licence,'MIT OR Apache-2.0');
  assert.match(rust.upstreamCommit,/^[a-f0-9]{40}$/);
  assert.ok(rust.licenceFiles.every(url=>url.includes('/'+rust.upstreamCommit+'/')));
  assert.ok(rust.upstreamPermalink.includes('/'+rust.upstreamCommit+'/'));
});

test('zero finalized results leaves staged real editions detached; private scopes cannot use even a stale overlay',async t=>{
  const db=memoryDb({through:'0094'}), sql=db.sqlite;
  t.after(()=>sql.close());
  function add(id,topic,scope) {
    sql.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner','active',1)")
      .run(id,id+'@example.test');
    sql.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,topic_key,source_scope,
      source_scope_review_pending,created_by,created_at,updated_at) VALUES(?,?,'Fixture','Fixture','reading','active','normal',?,?,0,?,'t','t')`)
      .run(id,id,topic,scope,id);
    return {id,learner_id:id,topic,allowed:scope==='supplemental'?1:0};
  }
  const py=add('py','python','supplemental'), rust=add('rust','rust','supplemental'), closed=add('closed','rust','notebook');
  const shared=[...await selectedPublicEditions(db)];
  assert.ok(shared.includes('reviewed-public:python-control-flow-r1'));
  assert.ok(shared.includes('reviewed-public:rust-control-flow-r1'));
  assert.ok(ids.every(id=>!shared.includes('reviewed-public:'+id)));
  const input={books:[py,rust,closed],shared:shared.map(x=>x.slice('reviewed-public:'.length)),
    week:'2026-12-20',lease:'offline',now,permitWrites:false};
  const outcome=await evaluateWeeklyRotations(db,input);
  assert.deepEqual([outcome.checked,outcome.belowThreshold,outcome.passedThreshold,outcome.rotated],[2,2,0,0]);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_public_source_pools').get().n,0);
  assert.deepEqual([...await selectedNotebookPublicEditions(db,py.id,py.learner_id,'python')],['reviewed-public:python-control-flow-r1']);
  const before=await contextExcerpt(db,{subjectId:rust.id,learnerId:rust.learner_id,query:'Rust if expression'});
  assert.ok(before.notes.every(n=>n.sourceId!=='reviewed-public:rust-control-flow-r2'));
  // Old intentionally fabricated pointer; the production adapter has no writer enabled.
  sql.prepare(`INSERT INTO notebook_public_source_pools(subject_id,learner_id,topic_key,editions,updated_at)
    VALUES('closed','closed','rust','["rust-control-flow-r2"]',?)`).run(now.toISOString());
  const denied=await contextExcerpt(db,{subjectId:closed.id,learnerId:closed.learner_id,query:'Rust if expression'});
  assert.equal(denied,undefined);
});

test('approved exact next versions are evaluated only after real source-use threshold; a pinned predecessor stays',()=>{
  for(const [id,baseId] of [['python-control-flow-r2','python-control-flow-r1'],['rust-control-flow-r2','rust-control-flow-r1']]) {
    const next=entries[id], base=publicBundles[baseId];
    const active={id:baseId,topic:base.topicKey,url:base.source.url,retrievedAt:base.source.retrievedAt};
    const candidate={id,topic:next.topicKey,url:next.source.url,retrievedAt:next.source.retrievedAt,review:reviews[id]};
    const input={allowed:true,topic:base.topicKey,active:[active],candidates:[candidate],
      approvedHosts:new Set([candidate.review.publisherHost]),now};
    assert.equal(planNotebookRotation({...input,used:new Set()}).action,'none');
    assert.deepEqual(planNotebookRotation({...input,used:new Set([baseId])}),{current:1,used:1,gate:'ready',action:'queue-replacement',next:id,retire:baseId});
    assert.equal(planNotebookRotation({...input,active:[{...active,pinned:true}],used:new Set([baseId])}).action,'none');
  }
});
