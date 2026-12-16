import { notebookCurrentStoredSourceCountSql } from './service.ts';
import type { EvidenceDb as Db } from '../evidence/submit.ts';
import { notebookSelectedPublicEditionsSql,publicBundleFamily,publicReferenceAllowedSql,publicReferenceTopicSql } from './public-bundles.ts';
import { publicRotationEvidenceCatalog,rotationEditionEvidenceSql,type RotationReadyScope } from './weekly-rotation.ts';
import { publicRotationPinnedEditionIds } from './public-rotation-reviews.ts';
import { berlinKnowledgeWeek,isBerlinKnowledgeWeeklyTime } from './weekly-schedule.mjs';
import { collectPublisherTagProposals,normalizeVersionedProposals,sdkCacheProposals,versionedFeedPolicy,versionedPublisherFeeds,
  type PublisherFeed,type VersionedSourceProposal } from './versioned-publisher-feeds.ts';

const fixedBook=/^sub_[a-f0-9]{20}$/;
const fixedOwner=/^[A-Za-z0-9_-]{1,128}$/;
const windowMatches=(scheduled:Date,actual:Date)=>Number.isFinite(+actual)&&Number.isFinite(+scheduled)&&
  isBerlinKnowledgeWeeklyTime(scheduled)&&+actual>=+scheduled&&+actual-+scheduled<10*60_000&&
  berlinKnowledgeWeek(actual)===berlinKnowledgeWeek(scheduled);
const checks=`WITH current AS (SELECT DISTINCT edition FROM (${notebookSelectedPublicEditionsSql('?1','?2','?3')})),
  verified AS (${rotationEditionEvidenceSql('?4','?5','?1')}),
  used AS (SELECT edition FROM current JOIN verified ON verified.edition_id=current.edition),
  extra AS (SELECT ${notebookCurrentStoredSourceCountSql('?1','?2')} n)`;
const epoch=`(SELECT epoch.epoch FROM public_rotation_lookup_approvals approval
  JOIN public_rotation_lookup_approval_epochs epoch USING(adapter_id)
  WHERE approval.adapter_id=?6 AND approval.policy_version=?7 AND approval.rights_class=?8
    AND approval.revoked_at IS NULL AND approval.approved_at<=?5 AND approval.expires_at>?5)`;
const ready=`
  EXISTS(SELECT 1 FROM subjects subject WHERE subject.id=?1 AND subject.learner_id=?2
    AND subject.status='active' AND subject.source_scope='supplemental'
    AND ${publicReferenceTopicSql('subject')}=?3 AND ${publicReferenceAllowedSql('subject')})
  AND ((SELECT count(*) FROM current)+(SELECT n FROM extra)) BETWEEN 1 AND 8
  AND (SELECT count(*) FROM used)*2>(SELECT count(*) FROM current)+(SELECT n FROM extra)
  AND EXISTS(SELECT 1 FROM used WHERE edition IN (SELECT value FROM json_each(?11)))`;
const held=`EXISTS(SELECT 1 FROM public_rotation_lookup_runs WHERE adapter_id=?6 AND week=?9
  AND request_token=?10 AND status='started' AND approval_epoch=${epoch})`;
const verifiedHere=`EXISTS(SELECT 1 FROM public_rotation_lookup_runs WHERE adapter_id=?6 AND week=?9
  AND status='verified' AND approval_epoch=${epoch})`;
const authenticScope=(scope:RotationReadyScope,feed:PublisherFeed)=>scope.topic===feed.topic&&
  fixedBook.test(scope.subjectId)&&fixedOwner.test(scope.learnerId);

type Result={status:'blocked'|'already-claimed'|'cancelled'|'unavailable'|'verified'; proposals?:VersionedSourceProposal[]};
type Input={enabled?:boolean;clock:()=>Date;fetcher?:typeof fetch};
function feedBindings(feed:PublisherFeed,scope:RotationReadyScope,time:Date,week:string,token:string) {
  const catalogue=publicRotationEvidenceCatalog();
  const members=catalogue.filter(row=>row.topic===feed.topic&&publicBundleFamily(row.id)===feed.family&&
    !publicRotationPinnedEditionIds.includes(row.id)).map(row=>row.id);
  return [scope.subjectId,scope.learnerId,feed.topic,JSON.stringify(catalogue),time.toISOString(),feed.id,
    versionedFeedPolicy.version,versionedFeedPolicy.rightsClass,week,token,JSON.stringify(members)] as const;
}
const knownUrls=()=>new Set(publicRotationEvidenceCatalog().map(row=>row.url));

async function collect(db:Db,feed:PublisherFeed,clock:Date,fetcher:typeof fetch){
  const known=knownUrls();
  if(feed.mode==='tags')return collectPublisherTagProposals(feed,fetcher,clock,known);
  // No learner IDs, consent, custom keywords, titles, release bodies or goals.
  // Read only links previously received under the existing opted-in pilot;
  // this never schedules or broadens that pilot and makes no second API call.
  const {results=[]}=await db.prepare(`SELECT source.tag,source.url,source.published_at,source.retrieved_at
    FROM weekly_ai_references source WHERE source.published_at>? AND source.published_at<=? AND source.retrieved_at<=?
    AND EXISTS(SELECT 1 FROM weekly_ai_reference_runs run
      WHERE run.status='verified' AND run.added_count>0 AND run.checked_at=source.retrieved_at)
    ORDER BY source.published_at DESC,source.tag LIMIT 30`)
    .bind(new Date(+clock-90*86_400_000).toISOString(),clock.toISOString(),clock.toISOString()).all<Record<string,unknown>>();
  return sdkCacheProposals(feed,results,clock,known);
}

/** Per-publisher authorization and durable weekly quota. The source exercise
 * majority is recomputed atomically at claim, just before request and on save. */
export async function collectEligibleVersionedFeed(db:Db,feed:PublisherFeed,scope:RotationReadyScope,scheduled:Date,input:Input):Promise<Result>{
  const now=input.clock();
  if(input.enabled!==true||!versionedPublisherFeeds.includes(feed)||!authenticScope(scope,feed)||!windowMatches(scheduled,now))return {status:'blocked'};
  const week=berlinKnowledgeWeek(scheduled), token=crypto.randomUUID();
  const bind=(at:Date)=>feedBindings(feed,scope,at,week,token);
  const started=await db.prepare(`${checks}
    INSERT INTO public_rotation_lookup_runs(adapter_id,week,request_token,claimed_at,status,approval_epoch)
    SELECT ?6,?9,?10,?5,'started',${epoch} WHERE ${epoch} IS NOT NULL AND (${ready})
    ON CONFLICT(adapter_id,week) DO NOTHING RETURNING request_token`)
    .bind(...bind(now)).first<{request_token:string}>();
  if(!started){
    const row=await db.prepare('SELECT 1 FROM public_rotation_lookup_runs WHERE adapter_id=? AND week=?').bind(feed.id,week).first();
    return {status:row?'already-claimed':'blocked'};
  }
  if(started.request_token!==token)return {status:'blocked'};
  const before=input.clock();
  const authorization=windowMatches(scheduled,before)
    ? await db.prepare(`${checks}
        SELECT approval.expires_at AS authorized_until FROM public_rotation_lookup_approvals approval
        WHERE approval.adapter_id=?6 AND (${ready}) AND ${held}`)
      .bind(...bind(before)).first<{authorized_until:string}>()
    : null;
  // D1 may have checked an earlier tick and returned after that tick or grant
  // expired. Recheck a fresh clock after the last await; do not await anything
  // between this positive fence and dispatching the fixed transport.
  const dispatchAt=input.clock();
  const authorizedUntil=authorization ? Date.parse(authorization.authorized_until) : NaN;
  if(!windowMatches(scheduled,dispatchAt)||+dispatchAt<+before||!Number.isFinite(authorizedUntil)||+dispatchAt>=authorizedUntil){
    await db.prepare(`UPDATE public_rotation_lookup_runs SET status='cancelled',finished_at=?
      WHERE adapter_id=? AND week=? AND request_token=? AND status='started'`)
      .bind((Number.isFinite(+dispatchAt)?dispatchAt:now).toISOString(),feed.id,week,token).run();
    return {status:'cancelled'};
  }
  let proposals:VersionedSourceProposal[]=[];
  try{ proposals=await collect(db,feed,dispatchAt,input.fetcher??fetch); }catch{
    // One claim/no retry; a timeout or transport failure may still have sent it.
  }
  const done=input.clock(), eligibleWindow=windowMatches(scheduled,done)&&+done>=+dispatchAt;
  const result=await db.prepare(`${checks},
    allowed AS (SELECT 1 WHERE ${held} AND (${ready}) AND ?13=1)
    UPDATE public_rotation_lookup_runs SET status=CASE
      WHEN NOT EXISTS(SELECT 1 FROM allowed) THEN 'cancelled'
      WHEN ?12 IS NULL THEN 'unavailable' ELSE 'verified' END,
      metadata=CASE WHEN EXISTS(SELECT 1 FROM allowed) THEN ?12 END, finished_at=?5
    WHERE adapter_id=?6 AND week=?9 AND request_token=?10 AND status='started' RETURNING status`)
    .bind(...bind(eligibleWindow?done:dispatchAt),proposals.length?JSON.stringify({version:1,proposals}):null,Number(eligibleWindow))
    .first<{status:Result['status']}>();
  const status=result?.status??'cancelled';
  return status==='verified'?{status,proposals}:{status};
}

type Status='disabled'|'no-ready-notebook'|'no-approved-connector'|'awaiting-entitlement'|'no-verified-proposal'|'ready-for-catalogue-review';
type FeedReceipt={adapterId:PublisherFeed['id'];topic:PublisherFeed['topic'];status:Status;
  forecastNotebooks:number;verifiedProposalNotebooks:number;proposals:VersionedSourceProposal[]};
export type VersionedDiscoveryReceipt={status:Status;readyNotebooks:number;noApprovedConnector:number;feeds:FeedReceipt[]};

/** Stamps a metadata-only review handoff, never an installable source. No scope
 * information is sent to the publisher or exported with the resulting receipt. */
export async function dispatchVersionedPublisherFeeds(db:Db,scopes:readonly RotationReadyScope[],scheduled:Date,input:Input):Promise<VersionedDiscoveryReceipt> {
  const unique=[...new Map(scopes.map(scope=>[scope.subjectId,scope])).values()];
  const receipt:VersionedDiscoveryReceipt={status:'disabled',readyNotebooks:unique.length,noApprovedConnector:0,feeds:[]};
  const clock=input.clock;
  if(input.enabled!==true||!windowMatches(scheduled,clock()))return receipt;
  if(!unique.length)return {...receipt,status:'no-ready-notebook'};
  const week=berlinKnowledgeWeek(scheduled), withConnector=new Set<string>();
  for(const feed of versionedPublisherFeeds) {
    const relevant:RotationReadyScope[]=[];
    const row:FeedReceipt={adapterId:feed.id,topic:feed.topic,status:'no-ready-notebook',
      forecastNotebooks:0,verifiedProposalNotebooks:0,proposals:[]};
    for(const scope of unique.filter(s=>authenticScope(s,feed))){
      // Separate forecast from entitlement and actual verified public receipt.
      // Passing a callback from passive evaluation is not authorization.
      const current=await db.prepare(`${checks} SELECT ${epoch} IS NOT NULL AS entitled WHERE ${ready}`)
        .bind(...feedBindings(feed,scope,clock(),week,'')).first<{entitled:number}>();
      if(!current)continue;
      relevant.push(scope);withConnector.add(scope.subjectId);
      if(current.entitled)row.status='no-verified-proposal';
    }
    row.forecastNotebooks=relevant.length;
    if(!relevant.length){receipt.feeds.push(row);continue;}
    if(row.status==='no-ready-notebook'){
      receipt.feeds.push({...row,status:'awaiting-entitlement'});continue;
    }
    const catalogue=knownUrls();
    // Load only a verified receipt whose epoch and rights are current, scoped
    // again to the validated source-use gate. Remains at most once after regrant.
    const recheck=async()=>{
      const verified: {subjectId:string;proposals:VersionedSourceProposal[]}[]=[];
      for(const scope of relevant) {
        const current=await db.prepare(`${checks}
          SELECT run.metadata FROM public_rotation_lookup_runs run WHERE run.adapter_id=?6 AND run.week=?9
          AND run.status='verified' AND run.approval_epoch=${epoch} AND (${ready})`)
          .bind(...feedBindings(feed,scope,clock(),week,'')).first<{metadata:string|null}>();
        const proposals=normalizeVersionedProposals(feed,current?.metadata,catalogue);
        if(proposals.length)verified.push({subjectId:scope.subjectId,proposals});
      }
      return verified;
    };
    let confirmed=await recheck();
    if(!confirmed.length){
      for(const scope of relevant) {
        const result=await collectEligibleVersionedFeed(db,feed,scope,scheduled,input);
        if(result.status!=='blocked')break;
      }
      confirmed=await recheck();
    }
    // Final recheck read rather than sending/upserting the response directly.
    if(confirmed.length)confirmed=await recheck();
    row.verifiedProposalNotebooks=confirmed.length;
    row.proposals=confirmed[0]?.proposals??[];
    if(row.proposals.length)row.status='ready-for-catalogue-review';
    receipt.feeds.push(row);
  }
  receipt.noApprovedConnector=unique.length-withConnector.size;
  receipt.status=receipt.feeds.some(x=>x.proposals.length)?'ready-for-catalogue-review':
    receipt.feeds.some(x=>x.status==='no-verified-proposal')?'no-verified-proposal':
    withConnector.size?'awaiting-entitlement':'no-approved-connector';
  return receipt;
}
