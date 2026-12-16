import { z } from 'zod';
import { publicBundleFamily,publicBundleIds,publicBundleRevision,publicBundles } from './public-bundles.ts';
import { publicRotationReviews } from './public-rotation-reviews.ts';
import { terms } from './terms.ts';
import { normalizeVersionedProposals,versionedPublisherFeeds } from './versioned-publisher-feeds.ts';

const body=(max:number)=>z.string().trim().min(1).max(max).refine(x=>!/[\p{Cc}]/u.test(x));
const reviewSchema=z.object({
  verifiedRenderedUrl:z.url(), reviewedAt:z.iso.datetime(),
  expectedPredecessorDigest:z.string().regex(/^[a-f0-9]{64}$/),
  originalSummaryConfirmed:z.literal(true), publicNoAccountConfirmed:z.literal(true),
  curriculumFitConfirmed:z.literal(true), noOriginalProseOrCode:z.literal(true),
  heading:body(110), originalSummary:body(720), anchor:body(32),
  aliases:z.array(body(72)).min(1).max(8), probe:body(120),
  rights:z.discriminatedUnion('licence',[
    z.object({licence:z.literal('PSF-2.0'),publisherLicenceUrl:z.url(),reviewedNoticeConfirmed:z.literal(true)}).strict(),
    z.object({licence:z.literal('MIT OR Apache-2.0'),sourceBookCommit:z.string().regex(/^[a-f0-9]{40}$/),
      toolchainBookTreeUrl:z.url(),noticeUrl:z.url(),reviewedNoticeConfirmed:z.literal(true)}).strict(),
  ]),
}).strict();
const sha=async(raw:unknown)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
  new TextEncoder().encode(JSON.stringify(raw))))).map(x=>x.toString(16).padStart(2,'0')).join('');

/** Offline, human-reviewed source admission draft only. A candidate always
 * needs a separately checked archive and licence review; no DB writes, lookup,
 * repo edits, tagging or automatic export happen here. */
export async function makeOfflineVersionReview(input:unknown,now:Date){
  const valid=z.object({proposal:z.object({adapterId:z.string()}).passthrough(),review:reviewSchema}).strict().parse(input);
  const feed=versionedPublisherFeeds.find(value=>value.id===valid.proposal.adapterId);
  if(!feed||feed.mode!=='tags')throw Error('No approved lesson-source intake for this feed');
  const previous=publicBundleIds.filter(id=>publicBundleFamily(id)===feed.family&&
    (!('rotationOnly'in publicBundles[id])||Object.hasOwn(publicRotationReviews,id)))
    .sort((a,b)=>publicBundleRevision(b)-publicBundleRevision(a))[0];
  if(!previous)throw Error('Exact reviewed catalogue predecessor required');
  const old=publicBundles[previous];
  const oldDigest=await sha(old);
  const knownUrls=new Set(publicBundleIds.map(id=>publicBundles[id].source.url as string));
  const [proposal]=normalizeVersionedProposals(feed,JSON.stringify({version:1,proposals:[valid.proposal]}),knownUrls);
  const r=valid.review, reviewedAt=new Date(r.reviewedAt);
  if(!proposal||!Number.isFinite(+now)||!Number.isFinite(+reviewedAt)||
    +reviewedAt>+now||+now-Date.parse(proposal.retrievedAt)>365*86_400_000||+reviewedAt<Date.parse(proposal.retrievedAt)||
    +reviewedAt<=Date.parse(old.source.retrievedAt)||r.verifiedRenderedUrl!==proposal.url||r.expectedPredecessorDigest!==oldDigest)
    throw Error('Exact public version, chronology and current predecessor were not verified');
  // Never admit a newly proposed rollback after a release advanced the family.
  const parts=(url:string)=>url.match(/\/(\d+)\.(\d+)\.(\d+)\//)?.slice(1).map(Number);
  const previousVersion=parts(old.source.url), candidateVersion=parts(proposal.url);
  const advances=candidateVersion&&previousVersion&&(candidateVersion[0]-previousVersion[0]||
    candidateVersion[1]-previousVersion[1]||candidateVersion[2]-previousVersion[2]);
  if(!advances||advances<0)
    throw Error('The rendered candidate must advance the family release version');

  let licenceFiles:string[], attribution:string, notice:string, evidenceUrl:string, upstream:string|undefined;
  if(feed.id==='cpython-release-tags'&&r.rights.licence==='PSF-2.0'){
    evidenceUrl='https://docs.python.org/release/'+proposal.version+'/license.html';
    if(r.rights.publisherLicenceUrl!==evidenceUrl)throw Error('Pinned Python license page required');
    licenceFiles=[evidenceUrl]; attribution='Python Software Foundation';
    notice='Copyright © 2001 Python Software Foundation; All Rights Reserved';
  } else if(feed.id==='rust-release-tags'&&r.rights.licence==='MIT OR Apache-2.0'){
    const root='https://github.com/rust-lang/book/blob/'+r.rights.sourceBookCommit+'/';
    if(r.rights.noticeUrl!==root+'COPYRIGHT'||r.rights.toolchainBookTreeUrl!==
      'https://api.github.com/repos/rust-lang/rust/contents/src/doc/book?ref='+proposal.version)
      throw Error('Exact versioned Rust Book tree and licence notices required');
    licenceFiles=[root+'COPYRIGHT',root+'LICENSE-MIT',root+'LICENSE-APACHE'];upstream=root+'src/ch03-05-control-flow.md';
    attribution='Steve Klabnik, Carol Nichols, Chris Krycho and the Rust community';
    notice='Copyright (c) 2010 The Rust Project Developers';
    evidenceUrl='https://doc.rust-lang.org/'+proposal.version+'/book/title-page.html';
  } else throw Error('Licence route does not match the reviewed publisher');
  if(!terms(r.heading+' '+r.originalSummary).includes(r.anchor))throw Error('Reviewed anchor missing from written summary');
  const editionId=feed.family+'-r'+(publicBundleRevision(previous)+1);
  const bundle={topicKey:feed.topic,rotationOnly:true as const,source:{url:proposal.url,title:old.source.title,publisher:attribution,
    sourceType:'official_doc' as const,retrievedAt:reviewedAt.toISOString(),readScope:'full' as const,language:'en',
    versionLabel:feed.id==='cpython-release-tags'?'Python '+proposal.version:'The Rust Book, Rust '+proposal.version+', ch. 3.5'},
    notes:[{heading:r.heading,body:r.originalSummary}],focus:[{anchor:r.anchor,phrases:[...new Set(r.aliases)]}],probe:r.probe};
  const review={reviewedAt:reviewedAt.toISOString(),evidenceUrl,publisherHost:new URL(proposal.url).hostname,
    permission:'link-and-original-summary' as const,decision:'approved' as const};
  const receipt={editionId,topic:feed.topic,digest:await sha([editionId,bundle,review]),predecessor:{id:previous,exactDigest:oldDigest},
    sourceUrl:proposal.url,proposalTagCommit:proposal.immutableTagCommit,upstreamPermalink:upstream??proposal.url,
    ...(r.rights.licence==='MIT OR Apache-2.0'?{releaseBinding:r.rights.toolchainBookTreeUrl}:{}),
    licence:r.rights.licence,licenceFiles,attribution,originalNotice:notice,
    retrievedAt:reviewedAt.toISOString(),purpose:'rotation-only',right:'link-and-original-summary'};
  return {state:'unpublished-review-packet' as const,editionId,bundle,review,receipt};
}
