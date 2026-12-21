import { aiSubjectEnabled } from '../ai-controls.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { berlinDay, cutoffFor } from '../daily-policy.ts';
import { addDays } from '../learner-model/rules.ts';
import { ApiError } from '../api-error.ts';
import { activeDailySubjectSql, dailyGeneralSubjectEligibleSql, dailySubjectEligibleSql, primaryBlocksDailySql, wholeLessonSubmissionSql } from './daily-eligibility.ts';
import { languageLaneEligibleSql, languageRequestSubjectSql, skillSplitKeySuffix } from './language-eligibility.ts';
import { usesAdaptivePlan } from '../subjects/sql.ts';
import { goalDailyEligibilitySql, goalDailyRolloutActive, goalDailyWriterPredicate, goalWriterForBook, type GoalWriterBindings } from './goal-policy.ts';

import { genericOrdinaryParentSql, nativeDailyTimeoutSql, ordinaryReplacementRef, ordinaryTimeoutBookSql, ordinaryTimeoutRecoverableSql, replaceableDailySql } from './daily-timeout.ts';
import { goalTimeoutAdmission, goalTimeoutSuffix, heldGoalDailyParentSql } from './goal-timeout.ts';

const initialSubjectEligibleSql = `s.status='setup' AND s.legacy_track IS NULL AND s.system_kind IS NULL AND u.status='active'
  AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.subject_id=s.id AND l.user_id=s.learner_id AND l.slot='primary')`;

export const scheduledPlanSql = "j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled'";
// Keep both the original job and its saved outcome as evidence. A replacement never gets its own replacement.
export const ordinaryParentSql = `EXISTS(
  SELECT 1 FROM subjects s WHERE s.id=j.subject_id AND s.learner_id=j.learner_id AND ${ordinaryTimeoutBookSql})`;
const ordinaryNativeTimeoutSql = `(${nativeDailyTimeoutSql}) AND (${ordinaryParentSql})`;
const genericOrdinaryCandidateSql = `EXISTS(SELECT 1 FROM subjects s WHERE s.id=j.subject_id
  AND s.learner_id=j.learner_id AND ${genericOrdinaryParentSql})`;
// Callers join the current scheduled job as j and the notebook as s.
export const scheduledDailyCandidateSql = (goalWriter: string, allowTimeout = false) => `(j.id IS NULL OR
  ((s.learning_purpose IS NOT 'language' OR (${goalWriter})) AND ${replaceableDailySql}
    AND NOT (${heldGoalDailyParentSql})
    AND NOT EXISTS(SELECT 1 FROM ai_jobs other WHERE other.learner_id=j.learner_id
      AND other.subject_id=j.subject_id AND other.learning_day=j.learning_day
      AND other.kind='plan' AND other.purpose='daily' AND other.trigger='scheduled' AND other.id<>j.id)
    AND (NOT (${ordinaryParentSql}) OR ${genericOrdinaryCandidateSql} ${allowTimeout ? `OR (${ordinaryTimeoutRecoverableSql})` : ''})))`;

export function dailyJobCap(bindings: QueueBindings) {
  const cap = Number(bindings.AI_JOBS_DAILY_CAP ?? 300);
  if (!Number.isInteger(cap) || cap < 1 || cap > 10000) throw new Error('Invalid job daily cap.');
  return cap;
}

export type QueueBindings = GoalWriterBindings & {
  ENVIRONMENT?: string;
  OPENAI_ENABLED?: string;
  ADAPTIVE_PILOT_SUBJECT_ID?: string;
  AI_JOBS_DAILY_CAP?: string;
  AI_QUEUE?: { send(body: unknown): Promise<unknown> };
};

export async function dispatchJob(
  bindings: QueueBindings,
  job: { id: string; kind: string; purpose: string; priority: number },
) {
  if (bindings.AI_QUEUE) await bindings.AI_QUEUE.send({ jobId: job.id, kind: job.kind, purpose: job.purpose });
}
export async function enqueue(
  db: EvidenceDb,
  bindings: QueueBindings,
  input: {
    learnerId: string;
    kind: 'plan' | 'assess';
    purpose: 'daily' | 'initial' | 'request' | 'submission' | 'recheck';
    subjectId?: string | null;
    refId?: string | null;
    /** Stable scheduler invocation identity; retries reuse it, later checks can create another daily job. */
    dailyRunId?: string;
    /** Null means there is no earlier job for the notebook and day. */
    scheduledDaily?: { id: string; dedupeKey: string; timeout?: true; ordinary?: true; goalTimeout?: true } | null;
    openingNotebook?: true;
    manualRunId?: string;
    skillSplitPrimary?:string;
    explicitLanguageRequest?:true;
    adaptiveRequest?: boolean;
    /** New keyed legacy extra only. Commit its receipt with the existing job INSERT. */
    extraAdmission?: { text: string; metadata: string; hourlyLimit: number };
    learningDay?: string;
    submittedPrimaryId?: string;
    /** Wait for the nightly runner instead of asking for an answer now. */
    tonight?: boolean;
  },
  now = new Date(),
) {
  const day = input.learningDay ?? berlinDay(now), stamp = now.toISOString();
  const subject = input.subjectId && input.kind === 'plan'
    ? await db.prepare('SELECT * FROM subjects WHERE id=? AND learner_id=?')
      .bind(input.subjectId, input.learnerId).first<{ id: string; legacy_track: string | null; ai_enabled: number; status: string; system_kind: string | null; learning_purpose: string | null; opening_protocol?: number }>()
    : null;
  const scopedDaily = !!subject && input.purpose === 'daily' && goalDailyRolloutActive(bindings, day) &&
    subject.status === 'active' && subject.system_kind !== 'explore' && (subject.legacy_track === null || subject.ai_enabled === 1);
  const goalAssignment = !!subject && (input.purpose === 'initial' ? subject.opening_protocol === 1 :
    scopedDaily || goalWriterForBook(bindings,day,input.learnerId,subject.id));
  const goalDaily = goalAssignment && input.purpose === 'daily';
  const goalOpening = goalAssignment && input.purpose === 'initial';
  const adaptive = input.kind === 'assess'
    ? !!input.subjectId && input.subjectId === bindings.ADAPTIVE_PILOT_SUBJECT_ID
    : !!subject && (input.purpose === 'daily' || input.adaptiveRequest === true) && usesAdaptivePlan(subject.id, subject.legacy_track, bindings.ADAPTIVE_PILOT_SUBJECT_ID);
  const timeoutRetry = input.scheduledDaily?.timeout === true;
  const goalTimeoutRetry = input.scheduledDaily?.goalTimeout === true;
  if (goalTimeoutRetry && (!goalDaily || !input.subjectId || day!==berlinDay(now) || bindings.OPENAI_ENABLED!=='true'))
    return { id:null,status:'unchanged',trigger:'scheduled',created:false };
  if (timeoutRetry && (goalDaily || !subject || day !== berlinDay(now) || bindings.OPENAI_ENABLED !== 'true'))
    return { id:null,status:'unchanged',trigger:'scheduled',created:false };
  const ordinaryRetry = input.scheduledDaily?.ordinary === true;
  if (ordinaryRetry && goalDaily) return { id:null,status:'unchanged',trigger:'scheduled',created:false };
  const languagePlan = !goalDaily && input.purpose === 'daily' && subject?.learning_purpose === 'language';
  const dailyKey = goalDaily ? day : languagePlan ? day+(input.skillSplitPrimary ? skillSplitKeySuffix : '') : input.manualRunId ? 'manual:' + input.manualRunId : input.subjectId && adaptive ? day : input.dailyRunId ?? stamp,
    dedupe = input.scheduledDaily && !languagePlan ? input.scheduledDaily.dedupeKey + (goalTimeoutRetry ? goalTimeoutSuffix : ':r1') :
      input.kind +
      ':' +
      input.purpose +
      ':' +
      input.learnerId +
      ':' +
      (input.purpose === 'daily' ? (input.subjectId ? input.subjectId + ':' : '') + dailyKey : (input.refId ?? input.subjectId ?? day)) + (goalOpening ? ':goal-v1' : '');
  const sameDaily = `j.learner_id=? AND j.subject_id=? AND j.learning_day=? AND ${scheduledPlanSql}`;
  const sameDailyBindings = [input.learnerId,input.subjectId,day];
  const existingGoalSlot = !goalDaily && input.purpose==='daily' && subject && await db.prepare(
    `SELECT 1 FROM ai_jobs j WHERE ${sameDaily} AND j.assignment_protocol=1 LIMIT 1`).bind(...sameDailyBindings).first();
  const useDailyIdentity = languagePlan || goalDaily || existingGoalSlot;
  const excludeReplacement = goalDaily && input.scheduledDaily?.id;
  type QueuedJob = {id:string;status:string;trigger:string;kind:string;purpose:string;priority:number;assignment_protocol:number};
  const jobFields = 'id,status,trigger,kind,purpose,priority,assignment_protocol';
  const findJob = () => goalTimeoutRetry
    ? db.prepare(`SELECT ${jobFields} FROM ai_jobs j WHERE j.dedupe_key=? AND ${sameDaily}
      AND j.assignment_protocol=1`).bind(dedupe,...sameDailyBindings).first<QueuedJob>()
    : db.prepare(`SELECT ${jobFields} FROM ai_jobs j WHERE j.dedupe_key=?
      ${goalOpening ? "OR (j.learner_id=? AND j.subject_id=? AND j.kind='plan' AND j.purpose='initial' AND j.assignment_protocol=1) LIMIT 1" : ''}
      ${useDailyIdentity ? 'OR ('+sameDaily+(excludeReplacement ? ' AND j.id<>?' : '')+') ORDER BY '+
        (goalDaily || existingGoalSlot ? "(j.dedupe_key LIKE '%:r1') DESC," : '')+'j.dedupe_key=? DESC,j.created_at DESC,j.id DESC LIMIT 1' : ''}`)
    .bind(dedupe,...(goalOpening ? [input.learnerId,input.subjectId] : []),...(useDailyIdentity ? [...sameDailyBindings,...(excludeReplacement ? [excludeReplacement] : []),dedupe] : []))
    .first<QueuedJob>();
  const existing = await findJob();
  if (existing) return {id:existing.id,status:existing.status,trigger:existing.trigger,kind:existing.kind,
    purpose:existing.purpose,priority:existing.priority,created:false};
  // A Goal daily job changes its daily writer identity only. It must not
  // pause independent extras; opening or earlier Goal extras still fence their
  // own protocol on rollback.
  if (!goalAssignment && subject && (subject.opening_protocol === 1 || (input.purpose !== 'initial' &&
    await db.prepare(`SELECT 1 FROM ai_jobs WHERE learner_id=? AND subject_id=? AND assignment_protocol=1
      ${input.purpose === 'request' ? "AND purpose IN ('initial','request')" : ''} LIMIT 1`).bind(input.learnerId,subject.id).first())))
    return { id:null,status:'unchanged',trigger:'scheduled',created:false };
  if (input.explicitLanguageRequest && !languagePlan && !goalDaily)
    throw new ApiError(409,'Sổ không còn đủ điều kiện soạn bài theo kỹ năng.');
  if (input.skillSplitPrimary && (!languagePlan || (!input.manualRunId && !input.explicitLanguageRequest)))
    throw new ApiError(409,'Bài trước vẫn được giữ để học tiếp.');
  const setting = await db
    .prepare('SELECT ai_budget FROM learner_settings WHERE user_id=?')
    .bind(input.learnerId)
    .first<{ ai_budget: string | null }>();
  const budget = JSON.parse(setting?.ai_budget ?? '{}');
  const cap = dailyJobCap(bindings);
  let trigger = input.purpose === 'daily' ? 'scheduled' : input.tonight ? 'deferred' : 'on_demand';
  let priority =
    input.purpose === 'recheck' ? 90 : input.purpose === 'submission' ? 80 : input.purpose === 'request' ? 60 : input.purpose === 'initial' ? 50 : 40;
  const used = await db
    .prepare("SELECT count(*) AS n FROM ai_jobs WHERE learner_id=? AND learning_day=? AND purpose=? AND trigger='on_demand'")
    .bind(input.learnerId, day, input.purpose)
    .first<{ n: number }>();
  const limit =
    input.purpose === 'submission'
      ? Number(budget.assessPerDay ?? 60)
      : input.purpose === 'recheck'
        ? Number(budget.recheckPerDay ?? 5)
        : input.purpose === 'request' && !adaptive
          ? Number(budget.requestNowPerDay ?? 2)
          : Infinity;
  if ((used?.n ?? 0) >= limit) {
    if (input.purpose === 'recheck') return { id: null, status: 'needs_human', trigger: 'deferred', created: false };
    trigger = 'deferred';
    priority = 20;
  }
  // Photos can only go to a runner that declares it reads images.
  const vision =
    input.kind === 'assess' && input.refId
      ? (
          await db
            .prepare(
              input.purpose === 'recheck'
                ? "SELECT EXISTS(SELECT 1 FROM disputes d JOIN attempts a ON a.id=d.attempt_id WHERE d.id=? AND a.attachment_ids<>'[]') AS v"
                : "SELECT EXISTS(SELECT 1 FROM attempts WHERE submission_id=? AND attachment_ids<>'[]') AS v",
            )
            .bind(input.refId)
            .first<{ v: number }>()
        )?.v
        ? 1
        : 0
      : 0;
  const id = 'job_' + crypto.randomUUID().replaceAll('-', '').slice(0, 20),
    expires = input.purpose === 'daily' ? cutoffFor(addDays(day, 1)) : new Date(now.getTime() + 36 * 3600000).toISOString();
  const scheduledGuard = goalDaily || input.scheduledDaily === undefined ? '' : `
    AND EXISTS(SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
      WHERE s.id=? AND s.learner_id=? AND ${languagePlan
        ? `${activeDailySubjectSql} AND ${languageRequestSubjectSql}` : dailyGeneralSubjectEligibleSql})
    ${languagePlan ? '' : `AND NOT EXISTS(SELECT 1 FROM ai_jobs j WHERE j.learner_id=? AND j.subject_id=?
      AND j.learning_day=? AND ${scheduledPlanSql} AND (j.id IS NOT ? OR NOT (${replaceableDailySql})
        ${timeoutRetry || ordinaryRetry ? '' : `OR (${ordinaryParentSql})`}))
      ${timeoutRetry || ordinaryRetry ? `AND EXISTS(SELECT 1 FROM ai_jobs j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
        WHERE j.id=? AND j.dedupe_key=? AND j.learner_id=? AND j.subject_id=? AND j.learning_day=? AND j.expires_at>?
          AND strftime('%Y-%m-%dT%H:%M:%fZ','now')>=? AND strftime('%Y-%m-%dT%H:%M:%fZ','now')<?
          AND ${timeoutRetry ? ordinaryTimeoutRecoverableSql : genericOrdinaryParentSql})` : ''}`}`;
  const scheduledBindings = goalDaily || input.scheduledDaily === undefined ? [] : [
    input.subjectId, input.learnerId,
    ...(languagePlan ? [] : [
      bindings.ADAPTIVE_PILOT_SUBJECT_ID ?? '',day,cutoffFor(day),input.learnerId,input.subjectId,day,input.scheduledDaily?.id ?? null,
      ...(timeoutRetry || ordinaryRetry ? [input.scheduledDaily!.id,input.scheduledDaily!.dedupeKey,input.learnerId,input.subjectId,day,stamp,cutoffFor(day),expires] : []),
    ]),
  ];
  const openingEligible = input.openingNotebook ? `SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.id=? AND s.learner_id=? AND ${initialSubjectEligibleSql}` : '';
  const openingBindings = input.openingNotebook ? [input.subjectId, input.learnerId] : [];
  const explicitGuard = !goalDaily && input.explicitLanguageRequest ? ` AND EXISTS(
    SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.id=? AND s.learner_id=? AND s.status='active' AND ${languageRequestSubjectSql})` : '';
  const laneGuard = languagePlan ? ` AND EXISTS(
    SELECT 1 FROM (SELECT ? AS learner,? AS subject,? AS day,? AS cutoff,? AS earlier) cfg
    WHERE ${languageLaneEligibleSql('cfg.learner','cfg.subject','cfg.day','cfg.cutoff','cfg.earlier')})` : '';
  const laneBindings = languagePlan ? [input.learnerId,input.subjectId,day,cutoffFor(day),input.skillSplitPrimary ?? null] : [];
  const preparedGuard = !goalDaily && input.submittedPrimaryId ? ` AND EXISTS(
    SELECT 1 FROM learning_lessons l JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id
    JOIN user u ON u.id=l.user_id WHERE l.id=? AND l.user_id=? AND l.subject_id=?
      AND l.slot='primary' AND (${wholeLessonSubmissionSql})<?
      AND s.legacy_track IS NULL AND s.status='active' AND s.system_kind IS NOT 'explore' AND u.status='active'
      AND ${languagePlan ? "s.learning_purpose='language' AND s.sensitivity='normal'" : `s.learning_purpose IS NOT 'language'
        AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.user_id=s.learner_id AND l.subject_id=s.id
          AND l.slot='primary' AND (${primaryBlocksDailySql(true)}))`})` : '';
  const preparedBindings = !goalDaily && input.submittedPrimaryId ? [
    input.submittedPrimaryId,input.learnerId,input.subjectId,cutoffFor(day),...(languagePlan ? [] : [day,cutoffFor(day)]),
  ] : [];
  const explicitBindings = !goalDaily && input.explicitLanguageRequest ? [input.subjectId,input.learnerId] : [];
  const goalRetry = goalTimeoutRetry
    ? goalTimeoutAdmission(bindings,day,input.learnerId,input.subjectId!,input.scheduledDaily!.id)
    : null;
  const goalGuard = goalRetry ? `AND EXISTS(SELECT 1 FROM timeout_parent WHERE dedupe_key=?)` : goalDaily ? `AND EXISTS(SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
    CROSS JOIN (SELECT ? AS day,? AS cutoff,? AS pilot) cfg
    WHERE s.learner_id=? AND s.id=? AND ${goalDailyEligibilitySql('cfg.day','cfg.cutoff','cfg.pilot')})
    AND NOT EXISTS(SELECT 1 FROM ai_jobs j WHERE ${sameDaily}
      AND (j.id IS NOT ? OR NOT (${replaceableDailySql}) OR (${heldGoalDailyParentSql})))` : '';
  const goalBindings = goalRetry ? [input.scheduledDaily!.dedupeKey] : goalDaily ? [day,cutoffFor(day),bindings.ADAPTIVE_PILOT_SUBJECT_ID ?? '',input.learnerId,input.subjectId,
    ...sameDailyBindings,input.scheduledDaily?.id ?? null] : [];
  // Bound both system and per-learner budgets in SQL to prevent concurrent requests exceeding caps.
  const admission = input.extraAdmission;
  const admissionGuard = admission ? ` AND NOT EXISTS(SELECT 1 FROM learner_requests WHERE id=?)
    AND NOT EXISTS(SELECT 1 FROM ai_jobs WHERE purpose='request' AND ref_id=?)
    AND EXISTS(SELECT 1 FROM subjects WHERE id=? AND learner_id=? AND status='active' AND legacy_track IS NOT NULL)
    AND (SELECT count(*) FROM learner_requests WHERE learner_id=? AND created_at>?)<?` : '';
  const insertJob = db
    .prepare(
      `${goalRetry ? goalRetry.ctes+' ' : ''}INSERT OR IGNORE INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,ref_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,needs_vision,adaptive,language_plan,journey_version,assignment_protocol)
 SELECT ?,?,?,CASE WHEN ?='on_demand' AND (SELECT count(*) FROM ai_jobs WHERE learner_id=? AND learning_day=? AND purpose=? AND trigger='on_demand')>=? THEN 'deferred' ELSE ? END,?,?,${goalRetry ? '(SELECT prior_lesson_id FROM timeout_parent)' : '?'},?,?, 'queued',?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM ai_jobs WHERE learning_day=?)<? ${preparedGuard}${scheduledGuard}
       ${languagePlan ? 'AND NOT EXISTS(SELECT 1 FROM ai_jobs j WHERE '+sameDaily+')' : ''}
       ${openingEligible ? ' AND EXISTS(' + openingEligible + ')' : ''}${explicitGuard}${laneGuard}${goalGuard}${admissionGuard}`,
    )
    .bind(
      ...(goalRetry?.bindings ?? []),
      id,
      input.kind,
      input.purpose,
      trigger,
      input.learnerId,
      day,
      input.purpose,
      Number.isFinite(limit) ? limit : 10000,
      trigger,
      input.learnerId,
      input.subjectId ?? null,
      ...(goalRetry ? [] : [input.scheduledDaily?.timeout ? input.scheduledDaily.id : input.scheduledDaily?.ordinary
        ? ordinaryReplacementRef+input.scheduledDaily.id : input.skillSplitPrimary ?? input.refId ?? null]),
      day,
      priority,
      dedupe,
      stamp,
      stamp,
      expires,
      vision,
      Number(adaptive),
      Number(languagePlan),
      0,
      Number(goalAssignment),
      day,
      cap,
      ...preparedBindings,
      ...scheduledBindings,
      ...(languagePlan ? sameDailyBindings : []),
      ...openingBindings,
      ...explicitBindings,
      ...laneBindings,
      ...goalBindings,
      ...(admission ? [input.refId,input.refId,input.subjectId,input.learnerId,input.learnerId,
        new Date(now.getTime()-3600000).toISOString(),admission.hourlyLimit] : []),
    );
  // A concurrent winner owns the dedupe key. Only the fresh job ID may insert
  // a receipt. A failure in either statement rolls the entire batch back.
  const result = admission ? (await db.batch([
    insertJob,
    db.prepare(`INSERT INTO learner_requests(id,learner_id,subject_id,kind,text,urgency,created_by,status,job_id,created_at,metadata)
      SELECT ref_id,learner_id,subject_id,'extra_practice',?,'now',learner_id,'in_job',id,created_at,?
      FROM ai_jobs WHERE id=? AND dedupe_key=? AND kind='plan' AND purpose='request' AND status='queued'`)
      .bind(admission.text,admission.metadata,id,dedupe),
    db.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=? AND NOT EXISTS(
      SELECT 1 FROM learner_requests r WHERE r.job_id=j.id AND r.id=j.ref_id AND r.learner_id=j.learner_id
        AND r.subject_id=j.subject_id AND r.status='in_job')) THEN json('missing extra receipt') ELSE 1 END`).bind(id),
  ]) as {meta:{changes:number}}[])[0] : await insertJob.run().catch(async error => {
    // When the INSERT response is lost, a new attempt may only read this same dedupe key.
    if (!timeoutRetry && !ordinaryRetry && !goalTimeoutRetry) throw error;
    const committed = await findJob();
    if (!committed) throw error;
    return {meta:{changes:0}};
  });
  const match = await findJob();
  if (!match && input.submittedPrimaryId) return { id: null, status: 'unchanged', trigger, created: false };
  if (!match && input.openingNotebook &&
      !await db.prepare(openingEligible).bind(...openingBindings).first())
    return { id: null, status: 'unchanged', trigger, created: false };
  if (!match && (goalDaily || input.scheduledDaily !== undefined)) {
    const usage = await db.prepare('SELECT count(*) AS n FROM ai_jobs WHERE learning_day=?').bind(day).first<{ n: number }>();
    if ((usage?.n ?? 0) < cap) return { id: null, status: 'unchanged', trigger, created: false };
  }
  if (!match && input.explicitLanguageRequest && !await db.prepare(
    `SELECT 1 WHERE 1=1${explicitGuard}`).bind(...explicitBindings).first())
    throw new ApiError(409,'Sổ không còn đủ điều kiện soạn bài theo kỹ năng.');
  if (!match && languagePlan && !await db.prepare(`SELECT 1 WHERE 1=1${laneGuard}`).bind(...laneBindings).first())
    throw new ApiError(409,'Sổ đang có bài cần học tiếp. Chưa cần xin bài mới.');
  if (!match) throw new ApiError(429, 'Hết ngân sách công việc trong ngày; không thay bài đang học.');
  const {assignment_protocol, ...saved} = match;
  const goalDailySend = goalDaily || (assignment_protocol===1 && saved.kind==='plan' && saved.purpose==='daily');
  // A losing readback can point to the replacement, even if this invocation
  // started before the original job existed. Only dispatch the row we inserted.
  const created = !!result.meta.changes && (!goalDailySend || saved.id===id);
  if ((admission || timeoutRetry || ordinaryRetry || goalDailySend) && !created) return { ...saved, created };
  // The consumer checks the saved request-to-job association before seeding or saving.
  if (input.purpose === 'request' && input.adaptiveRequest && input.refId) {
    await db.prepare(`UPDATE learner_requests SET status='in_job',job_id=?
      WHERE id=? AND learner_id=? AND subject_id=? AND status='queued' AND job_id IS NULL`)
      .bind(saved.id, input.refId, input.learnerId, input.subjectId).run();
  }
  if (input.subjectId && await aiSubjectEnabled(db, bindings, input.subjectId) && saved.status === 'queued' &&
      (saved.trigger !== 'deferred' || input.purpose === 'submission' || input.purpose === 'recheck')) {
    await bindings.AI_QUEUE?.send({ jobId: saved.id }).catch(() => console.error('OpenAI dispatch unavailable; queued job retained.'));
  } else if (created && !adaptive) {
    if (saved.trigger === 'on_demand')
      await dispatchJob(bindings, saved).catch(() => console.error('Dispatch unavailable; queued job retained.'));
  }
  return { ...saved, created };
}
export function queueInitialPlan(db: EvidenceDb, bindings: QueueBindings, learnerId: string, subjectId: string, now: Date) {
  return enqueue(db, bindings, { learnerId, subjectId, kind: 'plan', purpose: 'initial', openingNotebook: true }, now);
}

export async function recoverInitialPlans(db: EvidenceDb, bindings: QueueBindings, now: Date) {
  const {results:held = []} = await db.prepare(`UPDATE ai_jobs SET status='queued',context_snapshot=NULL,context_hash=NULL,
      outcome=NULL,error=NULL,finished_at=NULL,updated_at=?,expires_at=?
    WHERE id IN (SELECT j.id FROM ai_jobs j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
      JOIN user u ON u.id=s.learner_id
      WHERE ${initialSubjectEligibleSql} AND j.kind='plan' AND j.purpose='initial'
        AND j.assignment_protocol=s.opening_protocol AND j.status='cancelled' AND j.openai_calls=0
        AND json_extract(j.outcome,'$.reason')='notebook_source_hold'
        AND (s.source_scope IS NOT 'notebook' OR json_extract(j.outcome,'$.sourceVersion')
          IS NOT (SELECT seq FROM knowledge_versions WHERE status='active'))
      ORDER BY j.updated_at,j.id LIMIT 5)
    RETURNING id,subject_id,kind,purpose,priority`)
    .bind(now.toISOString(),new Date(now.getTime()+36*3600000).toISOString())
    .all<{id:string;subject_id:string;kind:string;purpose:string;priority:number}>();
  for (const job of held) {
    if (await aiSubjectEnabled(db,bindings,job.subject_id))
      await bindings.AI_QUEUE?.send({jobId:job.id}).catch(() => console.error('OpenAI dispatch unavailable; queued job retained.'));
    else
      await dispatchJob(bindings,job).catch(() => console.error('Dispatch unavailable; queued job retained.'));
  }
  const { results = [] } = await db.prepare(`SELECT s.id,s.learner_id FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE ${initialSubjectEligibleSql} AND NOT EXISTS(SELECT 1 FROM ai_jobs j
      WHERE j.learner_id=s.learner_id AND j.subject_id=s.id AND j.kind='plan' AND j.purpose='initial'
        AND j.assignment_protocol=s.opening_protocol)
    ORDER BY s.created_at,s.id LIMIT 5`).all<{ id: string; learner_id: string }>();
  for (const subject of results) {
    try {
      await queueInitialPlan(db, bindings, subject.learner_id, subject.id, now);
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) return;
      console.error('Initial plan job not queued:', error instanceof Error ? error.message : error);
    }
  }
}

export function scheduledSubjectPredicate(bindings: QueueBindings, day: string) {
  const pilot = bindings.ADAPTIVE_PILOT_SUBJECT_ID ?? '';
  const writer = goalDailyWriterPredicate(bindings,day);
  const legacy = `s.opening_protocol=0 AND NOT EXISTS(SELECT 1 FROM ai_jobs a WHERE a.learner_id=s.learner_id AND a.subject_id=s.id AND a.assignment_protocol=1)
    AND (${dailySubjectEligibleSql})`;
  if (writer.sql === '0') return {sql:legacy,bindings:[pilot,day,cutoffFor(day)]};
  if (writer.sql === '1') return {
    sql:`EXISTS(SELECT 1 FROM (SELECT ? AS day,? AS cutoff,? AS pilot) cfg WHERE ${goalDailyEligibilitySql('cfg.day','cfg.cutoff','cfg.pilot')})`,
    bindings:[day,cutoffFor(day),pilot],
  };
  return {sql:`CASE WHEN ${writer.sql} THEN EXISTS(
    SELECT 1 FROM (SELECT ? AS day,? AS cutoff,? AS pilot) cfg WHERE ${goalDailyEligibilitySql('cfg.day','cfg.cutoff','cfg.pilot')})
    ELSE (${legacy}) END`,bindings:[...writer.bindings,day,cutoffFor(day),pilot,pilot,day,cutoffFor(day)]};
}

export async function queueDaily(db: EvidenceDb, bindings: QueueBindings, now: Date, onlySubjects?: readonly string[], onlyMissing=false) {
  const day = berlinDay(now);
  const writer = goalDailyWriterPredicate(bindings,day);
  const eligible = scheduledSubjectPredicate(bindings,day);
  // One plan job per notebook keeps each lease, context and apply within the Free CPU and D1 query budget.
  const { results = [] } = await db
    .prepare(
      `SELECT s.id,s.learner_id,j.id AS prior_id,j.dedupe_key AS prior_key,(${ordinaryNativeTimeoutSql}) AS timeout,(${ordinaryParentSql}) AS ordinary
       FROM subjects s JOIN user u ON u.id=s.learner_id
       LEFT JOIN ai_jobs j ON j.learner_id=s.learner_id AND j.subject_id=s.id AND j.learning_day=? AND ${scheduledPlanSql}
       WHERE ${eligible.sql} AND ${scheduledDailyCandidateSql(writer.sql, bindings.OPENAI_ENABLED === 'true')}
       ORDER BY s.learner_id,s.weight DESC,s.id`,
    )
    .bind(day, ...eligible.bindings, ...writer.bindings)
    .all<{ id: string; learner_id: string; prior_id: string | null; prior_key: string | null; timeout: number; ordinary: number }>();
  // One notebook's failure (daily cap, D1 hiccup) must not stop the others.
  let failed = 0;
  const selected=results.filter(r=>(!onlySubjects || onlySubjects.includes(r.id)) && (!onlyMissing || !r.prior_id));
  for (const r of selected) {
    try {
      await enqueue(db, bindings, {
        learnerId: r.learner_id, kind: 'plan', purpose: 'daily', subjectId: r.id, dailyRunId: now.toISOString(),
        scheduledDaily: r.prior_id && r.prior_key ? { id: r.prior_id, dedupeKey: r.prior_key, ...(r.timeout ? {timeout:true} : r.ordinary ? {ordinary:true} : {}) } : null,
      }, now);
    } catch (error) {
      failed++;
      console.error('Daily plan job not queued:', error instanceof Error ? error.message : error);
    }
  }
  return { subjects: selected.length, failed };
}

/** Recover the durable handoff after a prepared plan was rejected on its learning day. */
export async function recoverFailedPreparedDaily(db: EvidenceDb, bindings: QueueBindings, now: Date) {
  const {results=[]}=await db.prepare(`SELECT DISTINCT subject_id FROM ai_jobs
    WHERE learning_day=? AND kind='plan' AND purpose='daily' AND trigger='scheduled'
      AND status='failed' AND subject_id IS NOT NULL AND result_hash IS NOT NULL
      AND json_extract(outcome,'$.reason') IN ('prepared_invalid','daily_context_changed')`)
    .bind(berlinDay(now)).all<{subject_id:string}>();
  if(!results.length) return {subjects:0,failed:0};
  return queueDaily(db,bindings,now,results.map(row=>row.subject_id));
}

/** Recover missing scheduled jobs only for notebooks captured as eligible at midnight. */
export async function recoverDailyFromSnapshot(db: EvidenceDb, bindings: QueueBindings, now: Date) {
  const {results=[]}=await db.prepare(`SELECT json_extract(s.value,'$.subjectId') AS subject_id
    FROM daily_cron_runs j, json_each(j.snapshot) s
    WHERE j.learning_day=? AND json_extract(s.value,'$.eligible')=1 AND EXISTS(SELECT 1 FROM subjects current
      WHERE current.id=json_extract(s.value,'$.subjectId') AND current.learner_id=json_extract(s.value,'$.learnerId'))`)
    .bind(berlinDay(now)).all<{subject_id:string}>();
  if(!results.length) return {subjects:0,failed:0};
  return queueDaily(db,bindings,now,results.map(row=>row.subject_id),true);
}

/** Prepare the next Berlin day after a whole-lesson submission in a scheduled custom notebook. */
export async function queuePreparedDaily(db: EvidenceDb, bindings: QueueBindings, learnerId: string, lessonId: string, now = new Date()) {
  const row = await db.prepare("SELECT l.subject_id FROM learning_lessons l JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id WHERE l.id=? AND l.user_id=? AND l.slot='primary' AND s.legacy_track IS NULL AND s.status='active' AND s.system_kind IS NOT 'explore'")
    .bind(lessonId, learnerId).first<{subject_id:string}>();
  if (!row) return null;
  const learningDay = addDays(berlinDay(now), 1);
  return enqueue(db, bindings, {learnerId, subjectId:row.subject_id, kind:'plan', purpose:'daily', learningDay, refId:lessonId, submittedPrimaryId:lessonId}, now);
}
