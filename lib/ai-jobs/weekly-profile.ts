import { berlinDay } from '../daily-policy.ts';
import type { PlanContext } from '../contracts/ai-common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { previousProfileWeek,weeklyProfileEvidenceSql,weeklyPracticePriority,weeklyPracticeAuthorRoleSql } from '../subjects/notebook-memory-evidence.ts';
import { contextHash,type Job } from './context/common.ts';

const eligible = `s.id=? AND s.learner_id=? AND s.status='active' AND s.sensitivity='normal'
  AND s.created_by=s.learner_id AND s.legacy_track IS NULL AND s.system_kind IS NULL
  AND s.source_scope='supplemental' AND s.source_scope_review_pending=0 AND s.revision=?
  AND ${weeklyPracticeAuthorRoleSql}`;
type StoredWeek = { evidence:string };
export type WeeklyPracticeContext = PlanContext & { weeklyPracticeProof?:StoredWeek };

export async function adaptFromWeeklyPractice(db:EvidenceDb,job:Job,context:PlanContext,now:Date):Promise<WeeklyPracticeContext>{
  const { adaptive,subjects }=context;
  if (job.kind !== 'plan' || !job.adaptive || !job.subject_id || subjects.length!==1 ||
      subjects[0]?.subjectId!==job.subject_id || context.roadmapProtocol!==2 || context.languagePlan ||
      context.ownedSourceIds || context.errorRevisitTarget || context.goalAssignment?.listen ||
      !adaptive?.step || adaptive.needsScaffold || !['learn','practice','review'].includes(adaptive.mode)) return context;
  if (job.purpose === 'daily' && !subjects[0].slot.eligibleForPrimary) return context;
  if (job.purpose !== 'daily') {
    const request = context.explorations[0];
    if (job.purpose !== 'request' || context.explorations.length!==1 || request?.subjectId!==job.subject_id ||
        request.kind!=='extra_practice' || request.text!=='Học mới' || request.focus ||
        adaptive.mode!=='learn') return context;
    const direct = await db.prepare(`SELECT 1 FROM learner_requests q WHERE q.id=? AND q.subject_id=?
      AND q.learner_id=? AND q.created_by=q.learner_id AND q.status='in_job'
      AND q.text='Học mới' AND json_extract(q.metadata,'$.mode')='learn'
      AND json_extract(q.metadata,'$.stepId') IS NULL AND json_extract(q.metadata,'$.focus') IS NULL
      AND json_extract(q.metadata,'$.sourceScope') IS NOT 'notebook'`)
      .bind(job.ref_id,job.subject_id,job.learner_id).first();
    if (!direct) return context;
  }
  const {from,through} = previousProfileWeek(job.learning_day);
  // Tomorrow's pre-generated plan cannot treat today's unfinished Berlin
  // week as closed. It remains an ordinary plan rather than a false review.
  if (through>=berlinDay(now)) return context;
  const proof=await db.prepare(`SELECT (${weeklyProfileEvidenceSql}) AS evidence FROM subjects s WHERE ${eligible}`)
    .bind(from,through,job.subject_id,job.learner_id,subjects[0].revision).first<StoredWeek>();
  if (!proof || !weeklyPracticePriority(JSON.parse(proof.evidence))) return context;
  // Provider-visible context retains the existing ABI, target and guidance.
  // Raw proof is internal and removed before any dispatch.
  const next={...context,adaptive:{...adaptive,needsScaffold:true}};
  return {...next,contextHash:await contextHash({...next,contextHash:undefined}),weeklyPracticeProof:proof};
}

export function weeklyPracticeStatement<T>(
  db:{prepare(sql:string):{bind(...values:unknown[]):T}},
  job:Job,key:string,now:Date,applyToken?:string,
):{guard:T;cleanup:T}|null {
  const stored=job.kind==='plan' && job.context_snapshot && JSON.parse(job.context_snapshot) as WeeklyPracticeContext;
  if (!stored || !stored.weeklyPracticeProof) return null;
  const {from,through}=previousProfileWeek(job.learning_day);
  const evidence=stored.weeklyPracticeProof.evidence;
  const tag=key+':weekly-practice';
  const scoped=`?< ? AND EXISTS(SELECT 1 FROM subjects s WHERE ${eligible}
    AND (${weeklyProfileEvidenceSql})=?)
    AND EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=? AND j.context_hash=?
      AND json_extract(j.context_snapshot,'$.adaptive.needsScaffold')=1)`;
  // Put the CHECK in its own statement, transactionally alongside both the
  // provider reservation and apply/prepare claim (D1 expression depth limit).
  const guard=db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,(${scoped})
    ${applyToken ? 'WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)' : ''}`)
    .bind(tag,through,berlinDay(now),job.subject_id,job.learner_id,stored.subjects[0].revision,from,through,evidence,
      job.id,job.context_hash,...(applyToken ? [job.id,applyToken] : []));
  return {guard,cleanup:db.prepare('DELETE FROM ai_apply_guards WHERE token=?').bind(tag)};
}
