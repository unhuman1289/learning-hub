import { berlinDay } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import type { Job } from './context/common.ts';
import { goalDailyWriterPredicate } from './goal-policy.ts';
import { ordinaryReplacementRef } from './daily-timeout.ts';
import { dailyJobCap, ordinaryParentSql, scheduledDailyCandidateSql, scheduledPlanSql, scheduledSubjectPredicate, type QueueBindings } from './queue.ts';

export class LegacyDailySourceSplit extends Error {}

export function isLegacyDailyGroup(job: Job) {
  return job.kind==='plan' && job.purpose==='daily' && job.trigger==='scheduled' && !job.subject_id;
}

const capacityReason = 'scheduled_group_capacity';
const groupOutcomeReasonSql = "json_extract(ai_jobs.outcome,'$.reason')";
export const groupedCapacityPendingSql = `${groupOutcomeReasonSql}='${capacityReason}'`;
export const groupedCapacityAvailableSql = (cap: string) => `(
  ${groupOutcomeReasonSql} IS NOT '${capacityReason}' OR
  (SELECT count(*) FROM ai_jobs used WHERE used.learning_day=ai_jobs.learning_day)<${cap}
)`;

/** Route schedulable slots; keep the parent queued when today's row budget is full. */
export async function splitLegacyDaily(db: EvidenceDb, bindings: QueueBindings, job: Job, now: Date, leaseHash: string|null = null) {
  const day = job.learning_day;
  const stamp = now.toISOString();
  const cap = dailyJobCap(bindings);
  const eligible = scheduledSubjectPredicate(bindings,day);
  const writer = goalDailyWriterPredicate(bindings,day);
  const ctes = `WITH cfg AS (
    SELECT ? AS parent_id,? AS day,? AS stamp,? AS pilot,? AS lease_hash,? AS cap
  ), parent AS (
    SELECT j.* FROM ai_jobs j,cfg WHERE j.id=cfg.parent_id AND j.kind='plan' AND j.purpose='daily'
      AND j.trigger='scheduled' AND j.subject_id IS NULL AND j.learning_day=cfg.day AND cfg.day=? AND j.expires_at>cfg.stamp
      AND ((cfg.lease_hash IS NULL AND j.status='queued') OR (j.status='leased' AND j.lease_token_sha256=cfg.lease_hash))
      AND j.apply_token IS NULL AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.origin_job_id=j.id)
  ), targets AS (
    SELECT s.id,s.learner_id,s.learning_purpose,s.weight,parent.expires_at,parent.created_at,cfg.day,cfg.stamp,(${writer.sql}) AS goal,
      (s.legacy_track IS NULL OR s.id=cfg.pilot) AS adaptive
    FROM parent JOIN subjects s ON s.learner_id=parent.learner_id JOIN user u ON u.id=s.learner_id CROSS JOIN cfg
    WHERE (${eligible.sql}) AND (NOT EXISTS(SELECT 1 FROM daily_cron_runs WHERE learning_day=cfg.day) OR EXISTS(
      SELECT 1 FROM daily_cron_runs run,json_each(run.snapshot) target WHERE run.learning_day=cfg.day
      AND json_extract(target.value,'$.learnerId')=s.learner_id AND json_extract(target.value,'$.subjectId')=s.id
      AND json_extract(target.value,'$.eligible')=1))
  ), awaiting AS (
    SELECT s.*,j.dedupe_key AS prior_key,CASE WHEN ${ordinaryParentSql} THEN j.id END AS ordinary_parent,(s.goal=0 AND s.learning_purpose IS 'language') AS language_plan FROM targets s
    LEFT JOIN ai_jobs j ON j.learner_id=s.learner_id AND j.subject_id=s.id AND j.learning_day=s.day AND ${scheduledPlanSql}
    WHERE ${scheduledDailyCandidateSql('s.goal=1')} AND NOT (s.goal=1 AND ${ordinaryParentSql})
  ), capacity AS (
    SELECT max(0,cap-(SELECT count(*) FROM ai_jobs WHERE learning_day=cfg.day)) AS remaining FROM cfg
  )`;
  const values = [job.id,day,stamp,bindings.ADAPTIVE_PILOT_SUBJECT_ID ?? '',
    leaseHash,cap,berlinDay(now),...writer.bindings,...eligible.bindings];
  const [insert, record] = await db.batch([
    db.prepare(`${ctes} INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,
      dedupe_key,ref_id,created_at,updated_at,expires_at,adaptive,language_plan,assignment_protocol)
      SELECT 'job_'||lower(hex(randomblob(10))),'plan','daily','scheduled',learner_id,id,day,40,'queued',
        coalesce(prior_key||':r1','plan:daily:'||learner_id||':'||id||':'||
          CASE WHEN adaptive OR goal OR language_plan THEN day ELSE created_at END),
        '${ordinaryReplacementRef}'||ordinary_parent,stamp,stamp,expires_at,adaptive,language_plan,goal
      FROM awaiting ORDER BY weight DESC,id LIMIT (SELECT remaining FROM capacity)
      RETURNING id`).bind(...values),
    db.prepare(`${ctes} UPDATE ai_jobs SET status=CASE WHEN NOT EXISTS(SELECT 1 FROM awaiting) THEN 'cancelled' ELSE 'queued' END,
      finished_at=CASE WHEN NOT EXISTS(SELECT 1 FROM awaiting) THEN ? ELSE NULL END,updated_at=?,
      lease_token_sha256=NULL,lease_expires_at=NULL,lease_count=lease_count-CASE WHEN status='leased' THEN 1 ELSE 0 END,
      error=CASE WHEN EXISTS(SELECT 1 FROM awaiting) THEN 'Hết ngân sách công việc trong ngày; còn sổ đang chờ.' ELSE NULL END,
      outcome=CASE WHEN NOT EXISTS(SELECT 1 FROM awaiting)
        THEN json_object('reason','scheduled_group_replaced','subjectIds',json(coalesce((SELECT json_group_array(id) FROM targets),'[]')))
        ELSE json_object('reason','${capacityReason}','pendingSubjectIds',json((SELECT json_group_array(id) FROM awaiting))) END
      WHERE id=(SELECT id FROM parent) AND (NOT EXISTS(SELECT 1 FROM awaiting) OR (SELECT remaining FROM capacity)=0)
      RETURNING status`).bind(...values,stamp,stamp),
  ]) as [{results?:{id:string}[]},{results?:{status:string}[]}];
  if (bindings.OPENAI_ENABLED==='true') {
    for (const child of insert.results ?? [])
      await bindings.AI_QUEUE?.send({jobId:child.id}).catch(()=>console.warn('Dispatch unavailable; scheduled plan retained.'));
  }
  if (record.results?.[0]?.status==='cancelled') return 'routed';
  if (record.results?.[0]?.status==='queued') return 'capacity';
  if (leaseHash) await db.prepare(`UPDATE ai_jobs SET status='queued',lease_count=lease_count-1,
    lease_token_sha256=NULL,lease_expires_at=NULL,updated_at=?
    WHERE id=? AND status='leased' AND lease_token_sha256=? AND apply_token IS NULL`).bind(stamp,job.id,leaseHash).run();
  const saved = await db.prepare(`SELECT json_extract(outcome,'$.reason') AS reason FROM ai_jobs WHERE id=?`)
    .bind(job.id).first<{reason:string|null}>();
  if (saved?.reason==='scheduled_group_replaced') return 'routed';
  if (saved?.reason===capacityReason) return 'capacity';
  return 'retry';
}
