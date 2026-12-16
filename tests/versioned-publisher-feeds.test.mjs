import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectPublisherTagProposals,normalizeVersionedProposals,sdkCacheProposals,versionedPublisherFeeds as feeds}
  from '../lib/knowledge/versioned-publisher-feeds.ts';
const [python,rust,sdk]=feeds;
const at=new Date('2026-12-20T03:10:00.000Z');
const tag=(name,sha='a'.repeat(40))=>({name,commit:{sha,url:'https://remote.invalid/PRIVATE_CANARY'},body:'RAW BODY CANARY'});
test('Python and Rust discover several future versioned official archives, not remote links, drafts, or unchanged versions',async()=>{
  for(const [feed,data,newest,excluded] of [
    [python,['v3.14.13','v3.14.11','v3.14.12','v3.15.0','v3.14.99rc1','v3.14.14'],'3.14.14','3.14.11'],
    [rust,['1.101.0','1.98.0','1.99.0','1.100.0','1.120.0-rc'],'1.101.0','1.98.0'],
  ]){
    const canonical=version=>feed===python?`https://docs.python.org/release/${version}/tutorial/controlflow.html`:
      `https://doc.rust-lang.org/${version}/book/ch03-05-control-flow.html`;
    const known=new Set([canonical(excluded)]);
    const found=await collectPublisherTagProposals(feed,async(url,request)=>{
      assert.equal(url,feed.endpoint);
      assert.deepEqual([request.method,request.redirect,request.credentials,request.referrerPolicy],['GET','manual','omit','no-referrer']);
      assert.deepEqual(Object.keys(request.headers).sort(),['Accept','X-GitHub-Api-Version']);
      return Response.json([...data.map(x=>tag(x)), tag('v3.14.999','noncommit')]);
    },at,known);
    assert.equal(found.length,3);
    assert.equal(found[0].version,newest);
    assert.ok(found.every(x=>x.url===canonical(x.version)&&x.rights==='awaiting-reuse-review'));
    assert.doesNotMatch(JSON.stringify(found),/CANARY|remote|\bbody\b/);
    assert.deepEqual(normalizeVersionedProposals(feed,JSON.stringify({version:1,proposals:found}),known),found);
    assert.deepEqual(normalizeVersionedProposals(feed,JSON.stringify({version:1,proposals:[{...found[0],url:'https://redirect.invalid'}]}),known),[]);
  }
});

test('metadata streams obey redirects/media type, record count, size and conflicting immutable tags',async()=>{
  const pull=response=>collectPublisherTagProposals(python,async()=>response,at,new Set());
  for(const response of [Response.redirect('https://remote.invalid',302),
    new Response('[]',{headers:{'Content-Type':'text/html'}}),Response.json(Array.from({length:31},()=>tag('v3.14.98'))),
    Response.json([{...tag('v3.14.30'),large:'a'.repeat(256*1024)}])])
    await assert.rejects(pull(response));
  assert.deepEqual(await pull(Response.json([tag('v3.14.13','a'.repeat(40)),tag('v3.14.13','b'.repeat(40))])),[]);
});

test('new archived catalogue revisions raise the feed floor; skipped older releases are not reproposed',async()=>{
  const known=new Set(['https://docs.python.org/release/3.14.15/tutorial/controlflow.html']);
  const found=await collectPublisherTagProposals(python,
    async()=>Response.json(['v3.14.12','v3.14.14','v3.14.15','v3.14.16'].map(v=>tag(v))),at,known);
  assert.deepEqual(found.map(p=>p.version),['3.14.16']);
});

test('SDK cache projects only stable, verified canonical public release metadata, never release bodies or query text',()=>{
  const make=(tag,at='2026-12-18T01:00:00.000Z')=>({tag,url:'https://github.com/openai/openai-agents-python/releases/tag/'+tag,
    published_at:at,retrieved_at:'2026-12-19T13:00:00.000Z',body:'PRIVATE_CANARY'});
  const results=sdkCacheProposals(sdk,[make('v0.10.0'),make('v0.11.0'),make('v0.12.0'),make('v0.100.0-rc'),
    make('v0.99.1','2026-08-01T01:00:00.000Z'),{...make('v0.99.2'),url:'https://foreign.invalid'}],at,new Set());
  assert.deepEqual(results.map(x=>x.version),['0.12.0','0.11.0','0.10.0']);
  assert.ok(results.every(x=>x.disposition==='metadata-proposal'));
  assert.doesNotMatch(JSON.stringify(results),/PRIVATE_CANARY|body/);
});

test('offline clearance produces unpublished same-family version and exact digest, but no unverified licence, predecessor, or SDK install',async()=>{
  const {makeOfflineVersionReview}=await import('../lib/knowledge/offline-version-review.ts');
  const {publicBundles}=await import('../lib/knowledge/public-bundles.ts');
  const {createHash}=await import('node:crypto');
  const pair=[
    {feed:python,tag:'v3.14.12',editionId:'python-control-flow-r3',previous:'python-control-flow-r2',
      rights:{licence:'PSF-2.0',publisherLicenceUrl:'https://docs.python.org/release/3.14.12/license.html',reviewedNoticeConfirmed:true}},
    {feed:rust,tag:'1.99.0',editionId:'rust-control-flow-r3',previous:'rust-control-flow-r2',
      rights:{licence:'MIT OR Apache-2.0',sourceBookCommit:'a'.repeat(40),
        toolchainBookTreeUrl:'https://api.github.com/repos/rust-lang/rust/contents/src/doc/book?ref=1.99.0',
        noticeUrl:'https://github.com/rust-lang/book/blob/'+'a'.repeat(40)+'/COPYRIGHT',reviewedNoticeConfirmed:true}},
  ];
  for (const {feed,tag:version,editionId,previous,rights} of pair){
    const [proposal]=await collectPublisherTagProposals(feed,async()=>Response.json([tag(version)]),at,new Set());
    const digest=createHash('sha256').update(JSON.stringify(publicBundles[previous])).digest('hex');
    const review={verifiedRenderedUrl:proposal.url,reviewedAt:'2026-12-20T04:30:00Z',expectedPredecessorDigest:digest,
      originalSummaryConfirmed:true,publicNoAccountConfirmed:true,curriculumFitConfirmed:true,noOriginalProseOrCode:true,
      heading:'Control flow',originalSummary:'A branch lets the program pick the next instruction.',anchor:'control',
      aliases:['control flow'],probe:'control flow',rights};
    const future=new Date('2026-12-21T05:10:00Z');
    const out=await makeOfflineVersionReview({proposal,review},future);
    assert.deepEqual([out.state,out.editionId,out.bundle.rotationOnly,out.receipt.predecessor.id],['unpublished-review-packet',editionId,true,previous]);
    assert.notEqual(out.receipt.digest,digest);
    for(const override of [{rights:{...rights,reviewedNoticeConfirmed:false}},{verifiedRenderedUrl:'https://bad.invalid'},
      {expectedPredecessorDigest:'0'.repeat(64)},{noOriginalProseOrCode:false}])
      await assert.rejects(makeOfflineVersionReview({proposal,review:{...review,...override}},future));
    await assert.rejects(makeOfflineVersionReview({proposal:{adapterId:sdk.id},review},future),/No approved lesson-source intake/);
  }
});
