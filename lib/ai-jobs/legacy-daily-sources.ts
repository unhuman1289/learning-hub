import { berlinDay } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import type { Job } from './context/common.ts';
import { goalWriterCohort } from './goal-policy.ts';
import { scheduledSubjectPredicate, type QueueBindings } from './queue.ts';

export class LegacyDailySourceSplit extends Error {}

export function isLegacyDailyGroup(job: Job) {
  return job.kind==='plan' && job.purpose==='daily' && job.trigger==='scheduled' && !job.subject_id;
}

/** Replace an uncommitted group envelope with the same per-sổ jobs the scheduler uses. */
export async function splitLegacyDaily(db: EvidenceDb, bindings: QueueBindings, job: Job, now: Date, leaseHash: string|null = null) {
  const day = job.learning_day;
  const stamp = now.toISOString();
  const cap = Number(bindings.AI_JOBS_DAILY_CAP ?? 300);
  if (!Number.isInteger(cap) || cap<1 || cap>10000) throw new Error('Invalid job daily cap.');
  const eligible = scheduledSubjectPredicate(bindings,day);
  const ctes = `WITH cfg AS (
    SELECT ? AS parent_id,? AS day,? AS stamp,? AS pilot,? AS goal,? AS lease_hash
  ), parent AS (
    SELECT j.* FROM ai_jobs j,cfg WHERE j.id=cfg.parent_id AND j.kind='plan' AND j.purpose='daily'
      AND j.trigger='scheduled' AND j.subject_id IS NULL AND j.learning_day=cfg.day AND cfg.day=? AND j.expires_at>cfg.stamp
      AND ((cfg.lease_hash IS NULL AND j.status='queued') OR (j.status='leased' AND j.lease_token_sha256=cfg.lease_hash))
      AND j.apply_token IS NULL AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.origin_job_id=j.id)
  ), targets AS (
    SELECT s.id,s.learner_id,parent.expires_at,parent.created_at,cfg.day,cfg.stamp,cfg.goal,
      (s.legacy_track IS NULL OR s.id=cfg.pilot) AS adaptive,
      (cfg.goal=0 AND s.learning_purpose IS 'language') AS language_plan
    FROM parent JOIN subjects s ON s.learner_id=parent.learner_id JOIN user u ON u.id=s.learner_id CROSS JOIN cfg
    WHERE (${eligible.sql}) AND (NOT EXISTS(SELECT 1 FROM daily_cron_runs WHERE learning_day=cfg.day) OR EXISTS(
      SELECT 1 FROM daily_cron_runs run,json_each(run.snapshot) target WHERE run.learning_day=cfg.day
      AND json_extract(target.value,'$.learnerId')=s.learner_id AND json_extract(target.value,'$.subjectId')=s.id
      AND json_extract(target.value,'$.eligible')=1))
  ), missing AS (
    SELECT t.* FROM targets t WHERE NOT EXISTS(SELECT 1 FROM ai_jobs j
      WHERE j.learner_id=t.learner_id AND j.subject_id=t.id AND j.learning_day=t.day
      AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled')
  )`;
  const values = [job.id,day,stamp,bindings.ADAPTIVE_PILOT_SUBJECT_ID ?? '',
    Number(goalWriterCohort(bindings,day).includes(job.learner_id)),leaseHash,berlinDay(now),...eligible.bindings];
  const [insert, close] = await db.batch([
    db.prepare(`${ctes} INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,
      dedupe_key,created_at,updated_at,expires_at,adaptive,language_plan,assignment_protocol)
      SELECT 'job_'||lower(hex(randomblob(10))),'plan','daily','scheduled',learner_id,id,day,40,'queued',
        'plan:daily:'||learner_id||':'||id||':'||CASE WHEN adaptive OR goal OR language_plan THEN day ELSE created_at END,
        stamp,stamp,expires_at,adaptive,language_plan,goal
      FROM missing WHERE (SELECT count(*) FROM missing)+(SELECT count(*)-1 FROM ai_jobs WHERE learning_day=?)<=?
      RETURNING id`).bind(...values,day,cap),
    db.prepare(`${ctes} UPDATE ai_jobs SET status='cancelled',finished_at=?,updated_at=?,
      lease_token_sha256=NULL,lease_expires_at=NULL,lease_count=lease_count-CASE WHEN status='leased' THEN 1 ELSE 0 END,
      outcome=json_object('reason','scheduled_group_replaced','subjectIds',json(coalesce((SELECT json_group_array(id) FROM targets),'[]')))
      WHERE id=(SELECT id FROM parent) AND NOT EXISTS(SELECT 1 FROM missing)`).bind(...values,stamp,stamp),
  ]) as [{results?:{id:string}[]},{meta:{changes?:number}}];
  if (bindings.OPENAI_ENABLED==='true') {
    for (const child of insert.results ?? [])
      await bindings.AI_QUEUE?.send({jobId:child.id}).catch(()=>console.warn('Dispatch unavailable; scheduled plan retained.'));
  }
  if (close.meta.changes) return true;
  if (leaseHash) await db.prepare(`UPDATE ai_jobs SET status='queued',lease_count=lease_count-1,
    lease_token_sha256=NULL,lease_expires_at=NULL,updated_at=?
    WHERE id=? AND status='leased' AND lease_token_sha256=? AND apply_token IS NULL`).bind(stamp,job.id,leaseHash).run();
  return !!await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND status='cancelled'
    AND json_extract(outcome,'$.reason')='scheduled_group_replaced'`).bind(job.id).first();
}
