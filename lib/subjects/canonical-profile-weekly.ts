import { berlinDay } from '../daily-policy.ts';
import { isBerlinKnowledgeWeeklyTime } from '../knowledge/weekly-schedule.mjs';
import type { EvidenceDb } from '../evidence/submit.ts';
import { canonicalStorageAdmission,patchCanonicalAssessment } from './canonical-profile.mjs';
import { finalizedWeeklyPracticeEvidenceSql,memoryEvidenceNote,previousProfileWeek } from './notebook-memory-evidence.ts';

const batchLimit=12;
// This job reads local independent outcomes and writes only the owner's
// private assessment. AI assignment, source, clinical and adult/guardian
// policies authorize distinct operations and are not changed here.
// A book created on another profile's behalf needs owner's adoption. An
// edited *protected layout* requires matching personal access; a delegated
// edit of an ordinary legacy goal, or an untouched generated draft, does not.
// A shared picker is not owner authentication. The same verified account
// must be able to sign in personally afterwards; don't require the short
// browser cookie to be active overnight. Direct sign-in remains age-neutral.
export const canonicalWeeklyOwnerSql=(sharedHousehold:boolean)=>sharedHousehold
  ? `EXISTS(SELECT 1 FROM speaking_profile_verifications v
      JOIN speaking_adult_accounts p ON p.id=v.learner_id
      JOIN speaking_verified_accounts a ON a.id=v.account_id
      WHERE v.learner_id=s.learner_id AND v.account_id=v.learner_id AND v.verified_at IS NOT NULL)`
  : `EXISTS(SELECT 1 FROM user u WHERE u.id=s.learner_id AND u.status='active' AND u.role IN ('admin','learner'))`;
const eligible=(sharedHousehold:boolean)=>`s.status='active' AND s.system_kind IS NULL
  AND ${canonicalWeeklyOwnerSql(sharedHousehold)}
  AND (s.created_by=s.learner_id OR (s.profile_text IS NOT NULL AND s.profile_private_layout=1 AND s.profile_edited=1))
  AND ${canonicalStorageAdmission}
  AND (s.profile_review_week IS NULL OR s.profile_review_week<?)
  AND s.profile_auto_assessment IS NOT '' AND length(trim(coalesce(s.profile_text,s.goal)))>0`;
const evidence=finalizedWeeklyPracticeEvidenceSql('(SELECT value FROM cutoff)');
type Candidate = {
  id:string; learner_id:string; goal:string; profile_text:string|null; profile_private_layout:number;
  profile_auto_assessment:string|null; revision:number;
};
const inWindow=(scheduled:Date,actual:Date)=>isBerlinKnowledgeWeeklyTime(scheduled)&&Number.isFinite(+actual)
  && +actual>=+scheduled&&+actual-+scheduled<10*60_000;

/** Local, deterministic review. This is not a new model/provider path. Birth,
 * raw texts, feedback and attachment contents never enter the evidence query.
 * One bounded batch per scheduled tick; unfinished work resumes another tick. */
export async function refreshCanonicalNotebookProfiles(db:EvidenceDb,scheduled:Date,
  options:{enabled?:boolean;sharedHousehold?:boolean;clock?:()=>Date}={}){
  const tally={checked:0,changed:0,unchanged:0,conflicts:0};
  const clock=options.clock??(()=>new Date());
  if(options.enabled!==true||!inWindow(scheduled,clock()))return {status:'disabled' as const,...tally};
  const {from,through}=previousProfileWeek(berlinDay(scheduled));
  const checkedAt=clock().toISOString();
  const scope=eligible(options.sharedHousehold===true);
  const {results:rows=[]}=await db.prepare(`SELECT s.id,s.learner_id,s.goal,s.profile_text,
    s.profile_private_layout,s.profile_auto_assessment,s.revision FROM subjects s WHERE ${scope}
    ORDER BY s.profile_review_week,s.id LIMIT ?`).bind(through,batchLimit).all<Candidate>();
  for(const row of rows){
    if(!inWindow(scheduled,clock()))break;
    tally.checked++;
    const proof=await db.prepare(`WITH cutoff(value) AS (SELECT ?1) SELECT (${evidence}) AS proof FROM subjects s WHERE s.id=? AND s.learner_id=? AND s.revision=? AND ${scope}`)
      .bind(checkedAt,from,through,row.id,row.learner_id,row.revision,through).first<{proof:string}>();
    if(!proof||!inWindow(scheduled,clock())){tally.conflicts++;continue;}
    const summary=memoryEvidenceNote(JSON.parse(proof.proof));
    const patch=patchCanonicalAssessment({
      text:row.profile_text??row.goal,guidance:row.goal,block:row.profile_auto_assessment,privateLayout:row.profile_private_layout===1,
      firstLegacy:row.profile_private_layout!==1&&row.profile_auto_assessment===null,
    },summary);
    const stamp=clock();
    if(!inWindow(scheduled,stamp))break;
    // The local proof and the manual revision are checked again in the same
    // write. Weekly automation never touches the authoring goal projection.
    const committed=await db.prepare(`WITH cutoff(value) AS (SELECT ?1) UPDATE subjects AS s SET profile_review_week=?,
        profile_text=CASE WHEN ?=1 THEN ? ELSE s.profile_text END,
        profile_auto_assessment=CASE WHEN ?=1 THEN ? ELSE s.profile_auto_assessment END,
        revision=s.revision+?,updated_at=CASE WHEN ?=1 THEN ? ELSE s.updated_at END
      WHERE s.id=? AND s.learner_id=? AND s.revision=? AND ${scope}
        AND (${evidence})=?
      RETURNING id`).bind(checkedAt,through,Number(!!patch),patch?.text??null,Number(!!patch),patch?.autoAssessment??null,
      Number(!!patch),Number(!!patch),stamp.toISOString(),row.id,row.learner_id,row.revision,through,
      from,through,proof.proof).first();
    if(!committed){tally.conflicts++;continue;}
    if(patch)tally.changed++;
    else tally.unchanged++;
  }
  return {status:'checked' as const,...tally};
}
