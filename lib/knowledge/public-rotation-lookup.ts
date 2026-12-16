import { notebookCurrentStoredSourceCountSql } from './service.ts';
import type { EvidenceDb as Db } from '../evidence/submit.ts';
import { notebookSelectedPublicEditionsSql, publicReferenceAllowedSql, publicReferenceTopicSql } from './public-bundles.ts';
import { publicRotationEvidenceCatalog, rotationEditionEvidenceSql, type RotationReadyScope } from './weekly-rotation.ts';
import { berlinKnowledgeWeek, isBerlinKnowledgeWeeklyTime } from './weekly-schedule.mjs';

export const pythonDocsRotationAdapter = Object.freeze({
  id:'python-docs-tutorial-metadata',
  policyVersion:'v1',
  rightsClass:'public-link-metadata-only',
  topic:'python',
  publisher:'Python Software Foundation',
  host:'docs.python.org',
  // This is a fixed reviewed publisher path, never chosen by a book, title,
  // query, remote document, redirect, provider or ordinary public link pilot.
  url:'https://docs.python.org/3/tutorial/datastructures.html',
} as const);
export type CandidateMetadata = {
  url:string; publisher:string; retrievedAt:string; lastModified:string|null;
  rights:'awaiting-reuse-review'; disposition:'metadata-proposal';
};
type Scope = { subjectId:string; learnerId:string };
type LookupResult = {
  status:'blocked'|'already-claimed'|'cancelled'|'unavailable'|'verified'; proposal?:CandidateMetadata;
};
const adapter = pythonDocsRotationAdapter;
const fixedBook=/^sub_[a-f0-9]{20}$/;
const fixedOwner=/^[A-Za-z0-9_-]{1,128}$/;
const fixedDate=/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const checks = `WITH current AS (${notebookSelectedPublicEditionsSql('?1','?2','?3')}),
  verified AS (${rotationEditionEvidenceSql('?4','?5','?1')}),
  extra AS (SELECT ${notebookCurrentStoredSourceCountSql('?1','?2')} n)`;
const approvalEpoch = `(
  SELECT epoch.epoch FROM public_rotation_lookup_approvals approval
  JOIN public_rotation_lookup_approval_epochs epoch USING(adapter_id)
  WHERE approval.adapter_id=?6 AND approval.policy_version=?7 AND approval.rights_class=?8
    AND approval.revoked_at IS NULL AND approval.approved_at<=?5 AND approval.expires_at>?5
)`;
const eligible = `
  EXISTS(SELECT 1 FROM subjects subject WHERE subject.id=?1 AND subject.learner_id=?2
     AND subject.status='active' AND subject.source_scope='supplemental' AND ${publicReferenceTopicSql('subject')}=?3 AND ${publicReferenceAllowedSql('subject')})
  AND ${approvalEpoch} IS NOT NULL
  AND ((SELECT count(*) FROM current)+(SELECT n FROM extra)) BETWEEN 1 AND 8
  AND NOT EXISTS(SELECT 1 FROM current JOIN json_each(?4) edition ON current.edition=json_extract(edition.value,'$.id')
    WHERE json_extract(edition.value,'$.url')=?11)
  AND (SELECT count(*) FROM verified JOIN current ON current.edition=verified.edition_id)*2>(SELECT count(*) FROM current)+(SELECT n FROM extra)
`;
const heldClaim=`EXISTS(SELECT 1 FROM public_rotation_lookup_runs
  WHERE adapter_id=?6 AND week=?9 AND request_token=?10 AND status='started' AND approval_epoch=${approvalEpoch})`;
const readyForFetch=`(${eligible}) AND ${heldClaim}`;

function responseDate(raw:string|null,time:Date){
  if(!raw||!fixedDate.test(raw))return null;
  const parsed=new Date(raw);
  return Number.isFinite(+parsed)&&parsed<=time&&parsed.toUTCString()===raw?parsed.toISOString():null;
}

/** One bounded first-party, metadata-only HEAD per approved Berlin week.
 * The weekly caller must opt in explicitly, and D1 recomputes readiness independently.
 * Metadata is never an installable source or permission to fetch its body. */
export async function lookupApprovedPublicRotationMetadata(
  db:Db, scope:Scope, scheduledAt:Date,
  opts:{enabled?:boolean; fetcher?:typeof fetch; clock?:()=>Date}={},
):Promise<LookupResult> {
  const localClock=opts.clock??(()=>new Date());
  const now=localClock();
  if(opts.enabled!==true||!fixedBook.test(scope.subjectId)||!fixedOwner.test(scope.learnerId)||!Number.isFinite(+now)||
    !Number.isFinite(+scheduledAt)||!isBerlinKnowledgeWeeklyTime(scheduledAt)||!isBerlinKnowledgeWeeklyTime(now)||berlinKnowledgeWeek(now)!==berlinKnowledgeWeek(scheduledAt))
    return {status:'blocked'};
  const week=berlinKnowledgeWeek(scheduledAt), token=crypto.randomUUID();
  const catalog=JSON.stringify(publicRotationEvidenceCatalog());
  const bind=(at:Date)=>[scope.subjectId,scope.learnerId,adapter.topic,catalog,at.toISOString(),adapter.id,
    adapter.policyVersion,adapter.rightsClass,week,token,adapter.url] as const;
  const claim=await db.prepare(`${checks}
    INSERT INTO public_rotation_lookup_runs(adapter_id,week,request_token,claimed_at,status,approval_epoch)
    SELECT ?6,?9,?10,?5,'started',${approvalEpoch} WHERE ${eligible}
    ON CONFLICT(adapter_id,week) DO NOTHING RETURNING request_token`).bind(...bind(now)).first<{request_token:string}>();
  if(!claim){
    const held=await db.prepare('SELECT 1 FROM public_rotation_lookup_runs WHERE adapter_id=? AND week=?').bind(adapter.id,week).first();
    return {status:held?'already-claimed':'blocked'};
  }
  if(claim.request_token!==token)return {status:'blocked'};
  const stillAllowed=(at:Date)=>db.prepare(`${checks} SELECT 1 WHERE ${readyForFetch}`).bind(...bind(at)).first();
  const before=localClock();
  if(!Number.isFinite(+before)||!isBerlinKnowledgeWeeklyTime(before)||!await stillAllowed(before)){
    await db.prepare(`UPDATE public_rotation_lookup_runs SET status='cancelled',finished_at=?
      WHERE adapter_id=? AND week=? AND request_token=? AND status='started'`)
      .bind(now.toISOString(),adapter.id,week,token).run();
    return {status:'cancelled'};
  }
  let proposal:CandidateMetadata|undefined;
  try {
    const response=await (opts.fetcher??fetch)(adapter.url,{
      method:'HEAD',credentials:'omit',redirect:'manual',referrerPolicy:'no-referrer',
      headers:{Accept:'text/html'},signal:AbortSignal.timeout(5000),
    });
    const text=response.headers.get('content-type')?.split(';')[0]?.trim();
    // Discard any non-compliant body, including a redirect document.
    await response.body?.cancel();
    if(response.status===200&&!response.redirected&&(!response.url||response.url===adapter.url)
      && !response.headers.get('location') && text==='text/html'){
      proposal={url:adapter.url,publisher:adapter.publisher,retrievedAt:before.toISOString(),
        lastModified:responseDate(response.headers.get('last-modified'),before),rights:'awaiting-reuse-review',disposition:'metadata-proposal'};
    }
  } catch {
    // At-most-once: a transport failure could have sent the request; no retry.
  }
  const done=localClock();
  const settledAt=Number.isFinite(+done)?done:before;
  const result=await db.prepare(`${checks},
    allowed AS (SELECT 1 WHERE ${readyForFetch})
    UPDATE public_rotation_lookup_runs SET
      status=CASE WHEN NOT EXISTS(SELECT 1 FROM allowed) THEN 'cancelled'
        WHEN ?12 IS NULL THEN 'unavailable' ELSE 'verified' END,
      metadata=CASE WHEN EXISTS(SELECT 1 FROM allowed) THEN ?12 END,finished_at=?5
    WHERE adapter_id=?6 AND week=?9 AND request_token=?10 AND status='started' RETURNING status`)
    .bind(...bind(settledAt),proposal ? JSON.stringify(proposal):null).first<{status:LookupResult['status']}>();
  const status=result?.status??'cancelled';
  return status==='verified' ? {status,...(proposal ? {proposal} : {})} : {status};
}


export type WeeklyPublicDiscoveryReceipt={
  status:'disabled'|'no-ready-notebook'|'no-approved-connector'|'awaiting-entitlement'|'no-verified-proposal'|'ready-for-catalogue-review';
  readyNotebooks:number;
  noApprovedConnector:number;
  coveredNotebooks:number;
  verifiedProposalNotebooks:number;
  proposal?:CandidateMetadata;
};
async function lookupEntitled(db:Db,at:Date){
  return Boolean(await db.prepare(`SELECT 1 FROM public_rotation_lookup_approvals approval
    JOIN public_rotation_lookup_approval_epochs epoch USING(adapter_id)
    WHERE approval.adapter_id=? AND approval.policy_version=? AND approval.rights_class=? AND approval.revoked_at IS NULL
      AND approval.approved_at<=? AND approval.expires_at>?`)
    .bind(adapter.id,adapter.policyVersion,adapter.rightsClass,at.toISOString(),at.toISOString()).first());
}
function normalizedReceipt(raw:unknown):CandidateMetadata|undefined {
  try {
    if(typeof raw!=='string') return;
    const value=JSON.parse(raw);
    if(value?.url!==adapter.url||value.publisher!==adapter.publisher||typeof value.retrievedAt!=='string'||
      new Date(value.retrievedAt).toISOString()!==value.retrievedAt||value.disposition!=='metadata-proposal'||
      value.rights!=='awaiting-reuse-review'||(value.lastModified!==null&&
        (typeof value.lastModified!=='string'||new Date(value.lastModified).toISOString()!==value.lastModified)))return;
    return {url:adapter.url,publisher:adapter.publisher,retrievedAt:value.retrievedAt,lastModified:value.lastModified,
      disposition:'metadata-proposal',rights:'awaiting-reuse-review'};
  }catch{return;}
}
async function sharedWeekProposal(db:Db, week:string, at:Date) {
  const row=await db.prepare(`SELECT run.metadata FROM public_rotation_lookup_runs run
    JOIN public_rotation_lookup_approval_epochs epoch ON epoch.adapter_id=run.adapter_id AND epoch.epoch=run.approval_epoch
    JOIN public_rotation_lookup_approvals approval ON approval.adapter_id=run.adapter_id
    WHERE run.adapter_id=? AND run.week=? AND run.status='verified'
      AND approval.policy_version=? AND approval.rights_class=? AND approval.revoked_at IS NULL
      AND approval.approved_at<=? AND approval.expires_at>?`)
    .bind(adapter.id,week,adapter.policyVersion,adapter.rightsClass,at.toISOString(),at.toISOString()).first<{metadata:string|null}>();
  return normalizedReceipt(row?.metadata);
}

/** Weekly handoff: one publicly reusable publisher response can inform all
 * separately ready notebooks in the covered taxonomy. No per-notebook
 * external requests, no delivery/source writes, and no identities in output.
 * Applying a later catalog revision still needs the rotation's own fresh gate. */
export async function dispatchWeeklyPublicRotationDiscovery(db:Db, scopes:readonly RotationReadyScope[], scheduledAt:Date,
  input:{enabled?:boolean;clock:()=>Date;fetcher?:typeof fetch}):Promise<WeeklyPublicDiscoveryReceipt> {
  const unique=[...new Map(scopes.map(scope=>[scope.subjectId,scope])).values()];
  // A new adapter must be chosen by an exact fixed topic and individually
  // approved; do not broaden unknown or private taxonomies.
  const covered=unique.filter(scope=>scope.topic===adapter.topic);
  const counts={readyNotebooks:unique.length,noApprovedConnector:unique.length-covered.length,
    coveredNotebooks:covered.length,verifiedProposalNotebooks:0};
  if(input.enabled!==true)return {status:'disabled',...counts};
  if(!unique.length)return {status:'no-ready-notebook',...counts};
  if(!covered.length)return {status:'no-approved-connector',...counts};
  const clock=input.clock;
  if(!await lookupEntitled(db,clock()))return {status:'awaiting-entitlement',...counts};
  const week=berlinKnowledgeWeek(scheduledAt);
  let proposal=await sharedWeekProposal(db,week,clock());
  if(!proposal){
    for(const scope of covered){
      const probe=await lookupApprovedPublicRotationMetadata(db,scope,scheduledAt,{...input,enabled:true});
      if(probe.status==='blocked')continue;
      proposal=probe.proposal;
      break; // The shared lease was claimed: never ask again on behalf of another book.
    }
    proposal??=await sharedWeekProposal(db,week,clock());
  }
  if(!proposal || !await lookupEntitled(db,clock()))return {status:'no-verified-proposal',...counts};
  // This is a counts-only review handoff, not a per-book grant or a swap.
  // Recheck each scoped readiness before counting it against the shared result.
  let verifiedProposalNotebooks=0;
  const catalog=JSON.stringify(publicRotationEvidenceCatalog());
  for(const scope of covered){
    const row=await db.prepare(`${checks} SELECT 1 WHERE ${eligible} AND EXISTS(
      SELECT 1 FROM public_rotation_lookup_runs WHERE adapter_id=?6 AND week=?9 AND status='verified' AND approval_epoch=${approvalEpoch})`)
      .bind(scope.subjectId,scope.learnerId,adapter.topic,catalog,clock().toISOString(),adapter.id,
        adapter.policyVersion,adapter.rightsClass,week,'',adapter.url).first();
    if(row)verifiedProposalNotebooks++;
  }
  const currentProposal=verifiedProposalNotebooks ? await sharedWeekProposal(db,week,clock()):undefined;
  return currentProposal ? {status:'ready-for-catalogue-review',...counts,verifiedProposalNotebooks,proposal:currentProposal}:
    {status:'no-verified-proposal',...counts};
}
