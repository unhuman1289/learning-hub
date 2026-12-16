import { decideAccess } from '../access.ts';
import { berlinDay } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { canonicalProfileOwnerAllowlistCte,canonicalProfileReachability } from './canonical-profile-reachability.ts';
import { finalizedWeeklyPracticeEvidenceSql,memoryEvidenceNote,previousProfileWeek } from './notebook-memory-evidence.ts';

export type SharedProfileProgress={from:string;through:string;attempts:number;correct:number;partial:number;incorrect:number};
type Viewer={id:string;role?:string|null;profileMode?:boolean};
const learnerId=/^[A-Za-z0-9_-]{1,128}$/;
const notebookId=/^sub_[0-9a-f]{20}$/;
const evidence=finalizedWeeklyPracticeEvidenceSql('(SELECT value FROM cutoff)');

/** Read-only fallback for an ordinary shared picker session, not a current
 * private owner session. No profile text, teacher context, raw grades, or result writes. */
export async function readSharedProfileProgress(db:EvidenceDb,viewer:Viewer,request:Request,subjectId:string,
    householdLegacyIds?:string,now=new Date(),currentlyPrivateOwner?:()=>Promise<boolean>):Promise<{status:403|404}|{status:200;recent:SharedProfileProgress|null}>{
  if(request.headers.get('X-LH-Profile')!==viewer.id)return {status:403};
  if(viewer.profileMode!==true||viewer.role!=='learner'||!notebookId.test(subjectId))return {status:404};
  const query=new URL(request.url).searchParams;
  const requested=query.getAll('learner');
  if(requested.length>1||requested.length&&(!learnerId.test(requested[0])||requested[0]===viewer.id))return {status:404};
  const target=requested[0]??viewer.id;
  // Check the existing progress capability before entering the query; the
  // same statement still has to verify an actual guardian relation if needed.
  if(!decideAccess(viewer,target,'read_progress',{viewerIsGuardian:target!==viewer.id}))return {status:404};
  const {from,through}=previousProfileWeek(berlinDay(now));
  const owner=canonicalProfileReachability(true,householdLegacyIds);
  const proof=await db.prepare(`WITH cutoff(value) AS (SELECT ?1), ${canonicalProfileOwnerAllowlistCte}
    SELECT (${evidence}) AS proof FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.id=? AND s.learner_id=? AND s.status='active' AND s.system_kind IS NULL AND u.status='active'
      AND ((length(u.id)=24 AND u.id GLOB 'prf_[a-f0-9]*' AND substr(u.id,5) NOT GLOB '*[^a-f0-9]*'
        AND u.email='profile+'||u.id||'@local.invalid')
        OR EXISTS(SELECT 1 FROM json_each((SELECT pins FROM canonical_profile_owner_allowlist)) j WHERE j.value=u.id))
      AND EXISTS(SELECT 1 FROM user actor WHERE actor.id=? AND actor.status='active'
        AND (actor.id=s.learner_id OR EXISTS(SELECT 1 FROM guardians g WHERE g.guardian_id=actor.id AND g.learner_id=s.learner_id)))`)
    .bind(now.toISOString(),owner.pins,from,through,subjectId,target,viewer.id).first<{proof:string}>();
  if(!proof)return {status:404};
  // Durable prior verification is not a current private session. A regular
  // picker session can see existing progress, never the canonical text. The
  // owner currently viewing their private profile keeps that view unchanged.
  if(target===viewer.id&&currentlyPrivateOwner&&await currentlyPrivateOwner())return {status:200,recent:null};
  const detail=JSON.parse(proof.proof);
  if(!memoryEvidenceNote(detail))return {status:200,recent:null};
  return {status:200,recent:{from,through,attempts:detail[1],correct:detail[4],partial:detail[5],incorrect:detail[6]}};
}
