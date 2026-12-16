import { berlinDay } from '../daily-policy.ts';
import type { PlanContext } from '../contracts/ai-common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { previousProfileWeek,finalizedWeeklyPracticeEvidenceSql,weeklyPracticePriority,weeklyPracticeAuthorRoleSql } from '../subjects/notebook-memory-evidence.ts';
import { DailyContextChanged } from './daily-context.ts';
import { contextHash,type Job } from './context/common.ts';

const eligible = `s.id=? AND s.learner_id=? AND s.status='active' AND s.sensitivity='normal'
  AND s.created_by=s.learner_id AND s.legacy_track IS NULL AND s.system_kind IS NULL
  AND s.source_scope='supplemental' AND s.source_scope_review_pending=0 AND s.revision=?
  AND ${weeklyPracticeAuthorRoleSql}`;
const proofPolicy='finalized-weekly-practice-v3';
// Legacy CEFR can have paid listening without a languagePlan. Keep that
// ordinary audio path, but never combine it with weekly-only adjustment.
const noListening="coalesce(json_extract(context_snapshot,'$.adaptive.listening.max'),0)=0";
const cutoffCte='WITH cutoff(value) AS (SELECT ?)';
const evidenceSql=finalizedWeeklyPracticeEvidenceSql('(SELECT value FROM cutoff)');
type StoredWeek = { evidence:string; policy?:string; cutoff?:string };
export class WeeklyPracticeChanged extends DailyContextChanged {
  constructor(){super();this.name='WeeklyPracticeChanged';}
}
export type WeeklyPracticeContext = PlanContext & { weeklyPracticeProof?:StoredWeek };

export async function adaptFromWeeklyPractice(db:EvidenceDb,job:Job,context:PlanContext,now:Date):Promise<WeeklyPracticeContext>{
  const { adaptive,subjects }=context;
  if (job.kind !== 'plan' || !job.adaptive || !job.subject_id || subjects.length!==1 ||
      subjects[0]?.subjectId!==job.subject_id || context.roadmapProtocol!==2 || context.languagePlan ||
      context.ownedSourceIds || context.errorRevisitTarget || context.goalAssignment?.listen ||
      !adaptive?.step || (adaptive.listening?.max??0)!==0 || adaptive.needsScaffold || !['learn','practice','review'].includes(adaptive.mode)) return context;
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
  const cutoff=now.toISOString();
  const proof=await db.prepare(`${cutoffCte} SELECT (${evidenceSql}) AS evidence FROM subjects s WHERE ${eligible}`)
    .bind(cutoff,from,through,job.subject_id,job.learner_id,subjects[0].revision).first<{evidence:string}>();
  if (!proof || !weeklyPracticePriority(JSON.parse(proof.evidence))) return context;
  // Provider-visible context retains the existing ABI, target and guidance.
  // Raw proof is internal and removed before any dispatch.
  const next={...context,adaptive:{...adaptive,needsScaffold:true}};
  return {...next,contextHash:await contextHash({...next,contextHash:undefined}),weeklyPracticeProof:{...proof,policy:proofPolicy,cutoff}};
}

function frozenPractice(job:Job):WeeklyPracticeContext|null {
  return job.kind==='plan'&&job.context_snapshot ? JSON.parse(job.context_snapshot) as WeeklyPracticeContext : null;
}

function weeklyPracticeScope(job:Job,now:Date){
  const stored=frozenPractice(job);
  if(!stored?.weeklyPracticeProof)return null;
  const {from,through}=previousProfileWeek(job.learning_day);
  const proof=stored.weeklyPracticeProof;
  const time=typeof proof.cutoff==='string'?new Date(proof.cutoff):null;
  const valid=proof.policy===proofPolicy&&(stored.adaptive?.listening?.max??0)===0&&time&&Number.isFinite(+time)&&time.toISOString()===proof.cutoff&&+time<=+now;
  const scoped=`?=1 AND ?<? AND EXISTS(SELECT 1 FROM subjects s WHERE ${eligible} AND (${evidenceSql})=?)
    AND EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=? AND j.context_hash=?
      AND json_extract(j.context_snapshot,'$.adaptive.needsScaffold')=1
      AND json_extract(j.context_snapshot,'$.weeklyPracticeProof.policy')=? AND ${noListening})`;
  return {scoped,params:[valid?time!.toISOString():now.toISOString(),Number(!!valid),through,berlinDay(now),
    job.subject_id,job.learner_id,stored.subjects?.[0]?.revision??null,from,through,proof.evidence??null,
    job.id,job.context_hash,proofPolicy]};
}

export async function assertWeeklyPracticeCurrent(db:EvidenceDb,job:Job,now:Date){
  const scope=weeklyPracticeScope(job,now);
  if(scope&&!await db.prepare(`${cutoffCte} SELECT 1 WHERE ${scope.scoped}`).bind(...scope.params).first())
    throw new WeeklyPracticeChanged();
}

/** A trusted worker may release an incompatible, unclaimed legacy lease;
 * never recycle a provider spend or touch a prepared artifact. New leases
 * already rebuild the context, and future prepared apply has the same guard. */
export async function retireLegacyWeeklyPracticeLease(db:EvidenceDb,job:Job,leaseClientId:string,now:Date){
  const stored=frozenPractice(job);
  const proof=stored?.weeklyPracticeProof;
  if(!proof||(proof.policy===proofPolicy&&(stored?.adaptive?.listening?.max??0)===0)||job.status!=='leased'||job.lease_client_id!==leaseClientId||!job.lease_token_sha256)
    return null;
  const stamp=now.toISOString();
  return db.prepare(`WITH retry_at(stamp) AS (SELECT ?) UPDATE ai_jobs SET
      status=CASE WHEN openai_calls=0 AND lease_count<3 AND expires_at>(SELECT stamp FROM retry_at) THEN 'queued' ELSE 'failed' END,
      finished_at=CASE WHEN openai_calls=0 AND lease_count<3 AND expires_at>(SELECT stamp FROM retry_at) THEN NULL ELSE ? END,
      error='Dữ liệu luyện tập tuần cần được kiểm tra lại.',updated_at=?,lease_token_sha256=NULL,lease_expires_at=NULL,
      context_snapshot=CASE WHEN openai_calls=0 THEN NULL ELSE context_snapshot END,
      context_hash=CASE WHEN openai_calls=0 THEN NULL ELSE context_hash END
    WHERE id=? AND status='leased' AND lease_client_id=? AND lease_token_sha256=? AND context_hash IS ? AND apply_token IS NULL
      AND json_type(context_snapshot,'$.weeklyPracticeProof') IS NOT NULL
      AND (json_extract(context_snapshot,'$.weeklyPracticeProof.policy') IS NOT ? OR NOT (${noListening}))
      AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=ai_jobs.id)
    RETURNING status`).bind(stamp,stamp,stamp,job.id,leaseClientId,job.lease_token_sha256,job.context_hash,proofPolicy)
    .first<{status:'queued'|'failed'}>();
}

export function weeklyPracticeStatement<T>(
  db:{prepare(sql:string):{bind(...values:unknown[]):T}},
  job:Job,key:string,now:Date,applyToken?:string,
):{guard:T;cleanup:T}|null {
  const scope=weeklyPracticeScope(job,now);
  if(!scope)return null;
  const tag=key+':weekly-practice';
  // The CHECK is transactionally alongside both the provider reservation and
  // apply/prepare claim, in its own statement to respect D1 depth limits.
  const [cutoff,...params]=scope.params;
  const guard=db.prepare(`${cutoffCte} INSERT INTO ai_apply_guards(token,valid) SELECT ?,(${scope.scoped})
    ${applyToken ? 'WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)' : ''}`)
    .bind(cutoff,tag,...params,...(applyToken ? [job.id,applyToken] : []));
  return {guard,cleanup:db.prepare('DELETE FROM ai_apply_guards WHERE token=?').bind(tag)};
}
