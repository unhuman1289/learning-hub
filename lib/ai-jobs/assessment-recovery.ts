import { berlinDay, cutoffFor } from '../daily-policy.ts';
import { addDays } from '../learner-model/rules.ts';
import { randomId } from '../hash.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { assessmentIdentitySql, assessmentJoins, assessmentKey, assessmentJobActiveSql, legacyAssessmentSeconds, legacyAssessmentWindowSql, latestPendingAttemptSql } from './assessment-status.ts';
import type { QueueBindings } from './queue.ts';

type Bindings = QueueBindings & { ASSESSMENT_ADMISSION_PAUSED?: string; OPENAI_API_KEY?: string };
type Work = {
  seq: number; submission_id: string; learner_id: string; lesson_id: string; subject_id: string;
  phase: 'handoff' | 'linked' | 'settled' | 'stopped'; token: string; failures: number; needs_vision: number;
  handoff_deadline: number; job_id: string; job_expires_at: number;
};
type Rows<T> = { results?: T[] }[];
const windowEnd = "(unixepoch('now') / 900 + 1) * 900";
const nowSql = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const expiresSql = "strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('now')+129600,'unixepoch')";
export const openAiLeaseClientId = 'openai-staging';
const queueReady = (env: Bindings) => env.OPENAI_ENABLED === 'true' && !!env.OPENAI_API_KEY && !!env.AI_QUEUE;

const handoffFence = `seq=?1 AND submission_id=?2 AND token=?3 AND phase='handoff'
  AND lease_until>unixepoch('now') AND handoff_deadline>unixepoch('now')`;
const workKeys = (w: Work) => [w.seq, w.submission_id, w.token];
const liveHandoff = `EXISTS(SELECT 1 FROM assessment_work WHERE ${handoffFence})`;
const liveHolder = `${liveHandoff} AND EXISTS(SELECT 1 FROM assessment_admission WHERE id=1 AND holder=?3)`;
const slots = `(WITH numbers(slot) AS (VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10),(11),(12),(13),(14),(15),(16)),
  occupied AS MATERIALIZED (SELECT slot,learner_id FROM assessment_work INDEXED BY assessment_work_slot WHERE slot IS NOT NULL)
  SELECT min(slot) FROM numbers
  WHERE slot NOT IN (SELECT slot FROM occupied) AND (SELECT count(*) FROM occupied WHERE learner_id=?4)<4)`;

function requiredChange(db: EvidenceDb, key: string) {
  return db.prepare(`INSERT INTO ai_apply_guards(token,valid)
    VALUES (?, CASE WHEN changes()=1 THEN 1 ELSE 0 END)`).bind(key);
}

async function claimHandoff(db: EvidenceDb) {
  const token = randomId('handoff_');
  // Select the due head first. A live lease cannot be bypassed by a second Worker.
  const result = await db.batch([
    db.prepare(`UPDATE assessment_work SET
      phase=CASE WHEN handoff_deadline<=unixepoch('now') OR failures>=8 THEN 'stopped' ELSE 'handoff' END,
      reason=CASE WHEN handoff_deadline<=unixepoch('now') THEN 'deadline' WHEN failures>=8 THEN 'retry_limit' END,
      due_at=CASE WHEN handoff_deadline>unixepoch('now') AND failures<8 THEN due_at END,
      lease_until=CASE WHEN handoff_deadline>unixepoch('now') AND failures<8 THEN unixepoch('now')+120 END,
      token=CASE WHEN handoff_deadline>unixepoch('now') AND failures<8 THEN ? END,
      failures=min(failures+1,8)
      WHERE seq=(SELECT seq FROM assessment_work INDEXED BY assessment_work_handoff_due
        WHERE phase='handoff' AND due_at<=unixepoch('now') ORDER BY due_at,seq LIMIT 1)
      AND (lease_until IS NULL OR lease_until<=unixepoch('now'))
      AND (handoff_deadline<=unixepoch('now') OR failures>=8
        OR NOT EXISTS(SELECT 1 FROM assessment_admission WHERE id=1 AND next_probe>unixepoch('now')))
      RETURNING *`).bind(token),
    db.prepare(`INSERT INTO assessment_admission(id,next_probe,holder)
      SELECT 1,${windowEnd},? WHERE changes()=1 AND EXISTS(
        SELECT 1 FROM assessment_work WHERE seq=(
          SELECT seq FROM assessment_work INDEXED BY assessment_work_handoff_due
          WHERE phase='handoff' AND due_at<=unixepoch('now') ORDER BY due_at,seq LIMIT 1)
        AND token=?)
      ON CONFLICT(id) DO UPDATE SET next_probe=excluded.next_probe,holder=excluded.holder,total=NULL,learner_used=NULL`)
      .bind(token, token),
  ]) as Rows<Work>;
  const work = result[0]?.results?.[0];
  return work?.phase === 'handoff' ? work : null;
}

async function deferHandoff(db: EvidenceDb, w: Work, reason: string, seconds: number, useFailure: boolean, until: number | null = null) {
  const stop = useFailure && w.failures === 8;
  await db.prepare(`UPDATE assessment_work SET phase=CASE WHEN ?4 OR handoff_deadline<=unixepoch('now') THEN 'stopped' ELSE 'handoff' END,
    due_at=CASE WHEN NOT ?4 AND handoff_deadline>unixepoch('now')
      THEN min(handoff_deadline,CASE WHEN ?5 IS NULL THEN unixepoch('now')+?6
        WHEN ?5>unixepoch('now') THEN ?5 ELSE unixepoch('now')+300 END) END,
    reason=CASE WHEN handoff_deadline<=unixepoch('now') THEN 'deadline' WHEN ?4 THEN 'retry_limit' ELSE ?7 END,
    token=NULL,lease_until=NULL,failures=failures-?8
    WHERE seq=?1 AND submission_id=?2 AND token=?3 AND phase='handoff' AND lease_until>unixepoch('now')`)
    .bind(...workKeys(w), Number(stop), until, seconds, reason, Number(!useFailure)).run();
}

const correctLink = `s.id=?2 AND s.learner_id=?4 AND s.lesson_id=?5 AND EXISTS(
  SELECT 1 FROM learning_lessons l WHERE l.id=s.lesson_id AND l.user_id=s.learner_id AND l.subject_id=?6)`;
const verifiedJob = `EXISTS(SELECT 1 FROM submissions s JOIN ai_jobs j ON j.id=?7
  WHERE ${correctLink} AND s.ai_job_id=j.id AND ${assessmentIdentitySql('j','s','?6')})`;

async function linkExisting(db: EvidenceDb, w: Work, jobId: string) {
  const keys = [...workKeys(w), w.learner_id, w.lesson_id, w.subject_id, jobId];
  const linkGuard = w.token + ':link';
  const workGuard = w.token + ':work';
  await db.batch([
    db.prepare(`UPDATE submissions AS s SET ai_job_id=?7
      WHERE ${correctLink} AND (s.ai_job_id IS NULL OR s.ai_job_id=?7) AND ${liveHolder}
      AND EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=?7 AND ${assessmentIdentitySql('j','s','?6')})`).bind(...keys),
    requiredChange(db, linkGuard),
    db.prepare(`UPDATE assessment_work SET phase='settled',due_at=NULL,lease_until=NULL,token=NULL,reason='existing_job',
      job_id=?7,job_expires_at=(SELECT unixepoch(expires_at) FROM ai_jobs WHERE id=?7)
      WHERE ${handoffFence} AND ${verifiedJob}
        AND EXISTS(SELECT 1 FROM assessment_admission WHERE id=1 AND holder=?3)`).bind(...keys),
    requiredChange(db, workGuard),
    db.prepare('DELETE FROM ai_apply_guards WHERE token IN (?,?)').bind(linkGuard, workGuard),
  ]);
}

async function createAssessmentJob(db: EvidenceDb, w: Work, day: string, dayStart: number, nextDay: number, cap: number, limit: number, adaptive: boolean) {
  const id = randomId('job_');
  const tallyGuard = w.token + ':quota', jobGuard = w.token + ':job', linkGuard = w.token + ':link', workGuard = w.token + ':work';
  const quota = 'SELECT total FROM assessment_admission WHERE id=1 AND holder=?3';
  const used = 'SELECT learner_used FROM assessment_admission WHERE id=1 AND holder=?3';
  const dayFence = "unixepoch('now')>=?8 AND unixepoch('now')<?9";
  const allowance = `(${quota})<?10`;
  const jobKeys = [...workKeys(w), w.learner_id, w.lesson_id, w.subject_id, id, dayStart, nextDay, cap];
  const changeWhenAdmitted = (key: string) => db.prepare(`INSERT INTO ai_apply_guards(token,valid)
    VALUES (?1,CASE WHEN changes()=(SELECT total<?3 FROM assessment_admission WHERE id=1 AND holder=?2) THEN 1 ELSE 0 END)`)
    .bind(key, w.token, cap);
  await db.batch([
    db.prepare(`WITH day_rows AS MATERIALIZED (
      SELECT learner_id,kind,purpose,trigger FROM ai_jobs INDEXED BY ai_jobs_budget WHERE learning_day=?6 LIMIT ?5
    ), tally AS (
      SELECT count(*) AS total,
        coalesce(sum(learner_id=?4 AND kind='assess' AND purpose='submission' AND trigger='on_demand'),0) AS learner_used
      FROM day_rows
    ) UPDATE assessment_admission AS a SET total=tally.total,learner_used=tally.learner_used,
      full_day=CASE WHEN tally.total=?5 THEN ?6 END, full_cap=CASE WHEN tally.total=?5 THEN ?5 END
      FROM tally WHERE a.id=1 AND a.holder=?3 AND a.total IS NULL AND ${liveHandoff}
        AND unixepoch('now')>=?7 AND unixepoch('now')<?8`)
      .bind(...workKeys(w), w.learner_id, cap, day, dayStart, nextDay),
    requiredChange(db, tallyGuard),
    db.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,ref_id,learning_day,priority,status,
      dedupe_key,created_at,updated_at,expires_at,needs_vision,adaptive)
      SELECT ?7,'assess','submission',CASE WHEN (${used})>=?12 THEN 'deferred' ELSE 'on_demand' END,
        ?4,?6,?2,?11,CASE WHEN (${used})>=?12 THEN 20 ELSE 80 END,'queued',?13,
        ${nowSql},${nowSql},${expiresSql},?14,?15
      WHERE ${liveHolder} AND ${dayFence} AND ${allowance} AND ${slots} IS NOT NULL
        AND EXISTS(SELECT 1 FROM submissions s WHERE ${correctLink} AND s.ai_job_id IS NULL)`)
      .bind(...jobKeys, day, Number.isNaN(limit) ? Number.MAX_SAFE_INTEGER : limit, assessmentKey(w.learner_id, w.submission_id), w.needs_vision, Number(adaptive)),
    changeWhenAdmitted(jobGuard),
    db.prepare(`UPDATE submissions AS s SET ai_job_id=?7
      WHERE ${correctLink} AND ai_job_id IS NULL AND ${liveHolder} AND ${dayFence} AND ${allowance}
        AND EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=?7 AND ${assessmentIdentitySql('j','s','?6')})`).bind(...jobKeys),
    changeWhenAdmitted(linkGuard),
    db.prepare(`UPDATE assessment_work SET
      phase=CASE WHEN ${allowance} THEN 'linked' ELSE 'handoff' END,
      job_id=CASE WHEN ${allowance} THEN ?7 END,
      job_expires_at=CASE WHEN ${allowance} THEN (SELECT unixepoch(expires_at) FROM ai_jobs WHERE id=?7) END,
      slot=CASE WHEN ${allowance} THEN ${slots} END,
      due_at=CASE WHEN ${allowance} THEN unixepoch('now') ELSE min(handoff_deadline,?9) END,
      failures=failures-CASE WHEN ${allowance} THEN 0 ELSE 1 END,
      reason=CASE WHEN ${allowance} THEN NULL ELSE 'daily_cap' END, token=NULL,lease_until=NULL
      WHERE ${handoffFence} AND EXISTS(SELECT 1 FROM assessment_admission WHERE id=1 AND holder=?3 AND total IS NOT NULL)
        AND ${dayFence} AND (NOT (${allowance}) OR (${slots} IS NOT NULL AND ${verifiedJob}))`).bind(...jobKeys),
    requiredChange(db, workGuard),
    db.prepare('DELETE FROM ai_apply_guards WHERE token IN (?,?,?,?)').bind(tallyGuard, jobGuard, linkGuard, workGuard),
  ]);
}

// Only adopt still-live, ungraded attempts. No completed grades or expired history is replayed.
export async function adoptUnqueuedAssessments(db: EvidenceDb) {
  await db.prepare(`INSERT INTO assessment_work(
    submission_id,learner_id,lesson_id,subject_id,needs_vision,legacy_adopted,phase,due_at,handoff_deadline)
    SELECT s.id,s.learner_id,s.lesson_id,l.subject_id,
      EXISTS(SELECT 1 FROM attempts photo WHERE photo.submission_id=s.id AND photo.learner_id=s.learner_id
        AND (${latestPendingAttemptSql('photo')}) AND photo.attachment_ids<>'[]'),
      1,'handoff',unixepoch('now'),unixepoch(s.created_at)+${legacyAssessmentSeconds}
    FROM submissions s INDEXED BY submissions_unlinked_assessment
    JOIN learning_lessons l ON l.id=s.lesson_id AND l.user_id=s.learner_id
    JOIN subjects subject ON subject.id=l.subject_id AND subject.learner_id=s.learner_id
    ${assessmentJoins('s', 'l.subject_id')}
    WHERE ${legacyAssessmentWindowSql('s')} AND assess_work.seq IS NULL
      AND (assess_job.id IS NULL OR (${assessmentJobActiveSql}))
      AND EXISTS(SELECT 1 FROM attempts a WHERE a.submission_id=s.id AND a.learner_id=s.learner_id
        AND a.lesson_id=s.lesson_id AND a.subject_id=l.subject_id AND (${latestPendingAttemptSql('a')}))
    ORDER BY s.created_at,s.id LIMIT 4
    ON CONFLICT(submission_id) DO NOTHING`).run();
}

export async function recoverAssessmentHandoff(db: EvidenceDb, env: Bindings, now = new Date()) {
  if (env.ASSESSMENT_ADMISSION_PAUSED === 'true') return;
  await adoptUnqueuedAssessments(db);
  const w = await claimHandoff(db);
  if (!w) return;
  const day = berlinDay(now), nextDay = Date.parse(cutoffFor(addDays(day, 1))) / 1000;
  try {
    const cap = Number(env.AI_JOBS_DAILY_CAP ?? 300);
    if (!Number.isInteger(cap) || cap < 1 || cap > 10000) throw new Error('Invalid job cap.');
    const current = await db.prepare(`SELECT s.ai_job_id,j.id AS canonical_job, ${slots} AS available_slot,
      a.full_day,a.full_cap,settings.ai_budget
      FROM submissions s JOIN subjects subject ON subject.id=?6 AND subject.learner_id=?4
      LEFT JOIN ai_jobs j ON ${assessmentIdentitySql('j','s','?6')}
      LEFT JOIN learner_settings settings ON settings.user_id=?4
      JOIN assessment_admission a ON a.id=1 AND a.holder=?3
      WHERE ${correctLink} AND ${liveHandoff}`)
      .bind(...workKeys(w), w.learner_id, w.lesson_id, w.subject_id).first<{
        ai_job_id: string | null; canonical_job: string | null; available_slot: number | null;
        full_day: string | null; full_cap: number | null; ai_budget: string | null;
      }>();
    if (!current) return;
    if (current.ai_job_id && current.ai_job_id !== current.canonical_job) {
      await db.prepare(`UPDATE assessment_work SET phase='stopped',due_at=NULL,token=NULL,lease_until=NULL,reason='link_mismatch'
        WHERE ${handoffFence}`).bind(...workKeys(w)).run();
      console.error('Assessment link mismatch.', { submissionId: w.submission_id });
      return;
    }
    if (current.canonical_job) return await linkExisting(db, w, current.canonical_job);
    if (!queueReady(env) || current.available_slot === null)
      return await deferHandoff(db, w, queueReady(env) ? 'slot_unavailable' : 'queue_unavailable', 900, false);
    if (current.full_day === day && current.full_cap === cap)
      return await deferHandoff(db, w, 'daily_cap', 0, false, nextDay);
    const capPerLearner = Number(JSON.parse(current.ai_budget ?? '{}').assessPerDay ?? 60);
    await createAssessmentJob(db, w, day, Date.parse(cutoffFor(day)) / 1000, nextDay, cap, capPerLearner,
      w.subject_id === env.ADAPTIVE_PILOT_SUBJECT_ID);
  } catch {
    // A lost batch response can leave the row linked. The original token then cannot defer it.
    await deferHandoff(db, w, 'handoff_retry', 300 * 2 ** (w.failures - 1), true);
  }
}

/** Linked dispatch owns the same committed job across retries, even while admission is paused. */
export async function dispatchLinkedAssessment(db: EvidenceDb, env: Bindings) {
  const token = randomId('linked_');
  const w = await db.prepare(`UPDATE assessment_work SET token=?,due_at=unixepoch('now')+120,lease_until=unixepoch('now')+120
    WHERE seq=(SELECT seq FROM assessment_work INDEXED BY assessment_work_linked_due
      WHERE phase='linked' AND due_at<=unixepoch('now') ORDER BY due_at,seq LIMIT 1)
    AND (lease_until IS NULL OR lease_until<=unixepoch('now')) RETURNING *`).bind(token).first<Work>();
  if (!w) return;
  const choice = await db.prepare(`WITH decision AS MATERIALIZED (
    SELECT CASE
      WHEN job_expires_at<=unixepoch('now') OR NOT EXISTS(
        SELECT 1 FROM submissions s JOIN ai_jobs j ON j.id=w.job_id
        WHERE s.id=w.submission_id AND s.learner_id=w.learner_id AND s.lesson_id=w.lesson_id
          AND s.ai_job_id=j.id AND ${assessmentIdentitySql('j','s','w.subject_id')}
          AND j.expires_at>${nowSql} AND j.status IN ('queued','leased')
      ) THEN 'settled'
      WHEN ?4 AND EXISTS(SELECT 1 FROM ai_jobs j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
        WHERE j.id=w.job_id
          AND (j.status='queued' OR (j.status='leased' AND j.lease_client_id=?5 AND j.lease_expires_at<=${nowSql}
            AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=j.id)))) THEN 'send'
      ELSE 'wait' END AS action
    FROM assessment_work w WHERE seq=?1 AND submission_id=?2 AND token=?3 AND phase='linked'
  ) UPDATE assessment_work SET
    phase=CASE WHEN (SELECT action FROM decision)='settled' THEN 'settled' ELSE 'linked' END,
    reason=CASE WHEN (SELECT action FROM decision)='settled' THEN 'job_closed' END,
    slot=CASE WHEN (SELECT action FROM decision)<>'settled' THEN slot END,
    due_at=CASE WHEN (SELECT action FROM decision)<>'settled' THEN
      min(job_expires_at,unixepoch('now')+CASE WHEN (SELECT action FROM decision)='send' AND sends<8 THEN (300 << sends) ELSE 900 END) END,
    sends=CASE WHEN (SELECT action FROM decision)='send' THEN min(sends+1,8) ELSE sends END,
    token=NULL,lease_until=NULL
    WHERE seq=?1 AND submission_id=?2 AND token=?3 AND phase='linked' AND lease_until>unixepoch('now')
      AND EXISTS(SELECT 1 FROM decision)
    RETURNING job_id,(SELECT action FROM decision) AS action`)
    .bind(...workKeys(w), Number(queueReady(env)), openAiLeaseClientId).first<{ job_id: string; action: string }>();
  if (choice?.action === 'send') await env.AI_QUEUE!.send({ jobId: choice.job_id });
}

/** Give newly admitted work a dispatch opportunity in the same scheduled tick. */
export async function runAssessmentHandoffTick(db: EvidenceDb, env: Bindings) {
  await recoverAssessmentHandoff(db, env).catch(() => console.error('Assessment admission tick failed.'));
  await dispatchLinkedAssessment(db, env).catch(() => console.error('Linked assessment dispatch tick failed.'));
}
