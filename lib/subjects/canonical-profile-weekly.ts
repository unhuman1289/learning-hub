import { berlinDay } from '../daily-policy.ts';
import { isBerlinKnowledgeWeeklyTime } from '../knowledge/weekly-schedule.mjs';
import type { EvidenceDb } from '../evidence/submit.ts';
import { canonicalStorageAdmission,patchCanonicalAssessment } from './canonical-profile.mjs';
import { memoryEvidenceNote,previousProfileWeek,weeklyPracticeAuthorRoleSql,weeklyProfileEvidenceSql } from './notebook-memory-evidence.ts';

const batchLimit=12;
const eligible=`s.status='active' AND s.sensitivity='normal' AND s.created_by=s.learner_id
  AND s.system_kind IS NULL AND s.legacy_track IS NULL AND s.ai_enabled=1
  AND s.source_scope='supplemental' AND s.source_scope_review_pending=0 AND ${weeklyPracticeAuthorRoleSql}
  AND ${canonicalStorageAdmission}
  AND (s.profile_review_week IS NULL OR s.profile_review_week<?)
  AND s.profile_auto_assessment IS NOT '' AND length(trim(coalesce(s.profile_text,s.goal)))>0`;
const evidence=weeklyProfileEvidenceSql+`
  AND a.context='lesson' AND julianday(a.created_at)<=julianday(?1)
  AND julianday(g.created_at)<=julianday(?1) AND julianday(sub.graded_at)<=julianday(?1)
  AND (length(trim(coalesce(a.answer,'')))>0 OR json_array_length(
    CASE WHEN json_valid(a.attachment_ids) THEN a.attachment_ids ELSE '[]' END)>0)
  AND NOT EXISTS(SELECT 1 FROM disputes d WHERE d.attempt_id=a.id AND d.learner_id=a.learner_id
    AND d.status IN ('open','rechecking','needs_human','item_void'))
  AND EXISTS(SELECT 1 FROM learning_lessons l WHERE l.id=a.lesson_id AND l.user_id=a.learner_id
    AND l.subject_id=a.subject_id AND julianday(l.completed_at)<=julianday(?1))`;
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
  options:{enabled?:boolean;clock?:()=>Date}={}){
  const tally={checked:0,changed:0,unchanged:0,conflicts:0};
  const clock=options.clock??(()=>new Date());
  if(options.enabled!==true||!inWindow(scheduled,clock()))return {status:'disabled' as const,...tally};
  const {from,through}=previousProfileWeek(berlinDay(scheduled));
  const checkedAt=clock().toISOString();
  const {results:rows=[]}=await db.prepare(`SELECT s.id,s.learner_id,s.goal,s.profile_text,
    s.profile_private_layout,s.profile_auto_assessment,s.revision FROM subjects s WHERE ${eligible}
    ORDER BY s.profile_review_week,s.id LIMIT ?`).bind(through,batchLimit).all<Candidate>();
  for(const row of rows){
    if(!inWindow(scheduled,clock()))break;
    tally.checked++;
    const proof=await db.prepare(`WITH cutoff(value) AS (SELECT ?1) SELECT (${evidence}) AS proof FROM subjects s WHERE s.id=? AND s.learner_id=? AND s.revision=? AND ${eligible}`)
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
      WHERE s.id=? AND s.learner_id=? AND s.revision=? AND ${eligible}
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
