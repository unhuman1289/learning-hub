import { ApiError } from '../api-error.ts';
import { cutoffFor, nextBerlinCutoff } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import type { Job } from './context/common.ts';
import { primaryBlocksDailySql, primarySnapshotSql } from './daily-eligibility.ts';
import { journeyApplyEligibleSql, languageSnapshotMatchesSql } from './language-eligibility.ts';
import { assessmentActiveSql, assessmentJoins } from './assessment-status.ts';
import { isDailyReplacement, ordinaryReplacementSql, ordinaryReplacementLineageSql } from './daily-timeout.ts';
import { openAiCallLimitSql } from '../subjects/intent.ts';
import { goalPreparedEvidenceSql, goalPrimaryAvailableSql } from './goal-policy.ts';
import { goalTimeoutDaySql, goalTimeoutParentMatchSql, goalTimeoutParentSql, isGoalTimeoutChild,
  noOtherGoalDailySql, unmarkedGoalTimeoutChildSql } from './goal-timeout.ts';
import { openAiLeaseClientId } from './assessment-recovery.ts';

export const dailyContextChangedMessage = 'Sổ hoặc bài đang học đã thay đổi; cần soạn lại với ngữ cảnh mới.';

export class DailyContextChanged extends ApiError {
  constructor() {
    super(409, dailyContextChangedMessage);
    this.name = 'DailyContextChanged';
  }
}

// The submitted primary can have one or more assessment jobs. Wait for their
// writes to settle before spending a model call or recording a prepared plan.
export const pendingPrimaryAssessmentSql = `ai_jobs.ref_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM submissions sub
  ${assessmentJoins('sub', 'ai_jobs.subject_id')}
  WHERE sub.lesson_id=ai_jobs.ref_id AND sub.learner_id=ai_jobs.learner_id
    AND ${assessmentActiveSql('sub')}
)`;

const revisitCurriculumMatchesSql = `(json_type(ai_jobs.context_snapshot,'$.errorRevisitTarget') IS NULL OR (
  s.level IS json_extract(ai_jobs.context_snapshot,'$.subjects[0].level')
  AND s.curriculum IS json_extract(ai_jobs.context_snapshot,'$.subjects[0].curriculum')
  AND ai_jobs.journey_version=0
  AND CASE json_extract(ai_jobs.context_snapshot,'$.errorRevisitTarget.modality')
    WHEN 'write' THEN ai_jobs.language_plan=1 AND ai_jobs.assignment_protocol=0
    WHEN 'domain' THEN ai_jobs.language_plan=0 AND ai_jobs.assignment_protocol=1
    ELSE 0 END))`;

// Checks the lease's stored snapshot. Reuse this predicate when storing a prepared result.
const dailyContextMatchesSql = `ai_jobs.context_snapshot IS NOT NULL
  AND (ai_jobs.language_plan=1 OR NOT (${pendingPrimaryAssessmentSql}))
  AND (ai_jobs.subject_id IS NULL OR json_array_length(ai_jobs.context_snapshot,'$.subjects')=1)
  AND NOT EXISTS (
    SELECT 1 FROM json_each(ai_jobs.context_snapshot,'$.subjects') c
    LEFT JOIN subjects s ON s.id=json_extract(c.value,'$.subjectId') AND s.learner_id=ai_jobs.learner_id
    WHERE s.id IS NULL OR s.status<>'active' OR s.system_kind='explore'
      OR s.revision<>json_extract(c.value,'$.revision')
      OR NOT ${revisitCurriculumMatchesSql}
      OR (ai_jobs.language_plan=1 AND (s.learning_purpose IS NOT 'language'
          OR s.target_language IS NOT json_extract(ai_jobs.context_snapshot,'$.languagePlan.targetLanguage')
          OR NOT EXISTS(SELECT 1 FROM user u WHERE u.id=s.learner_id AND u.status='active')
          OR (json_type(ai_jobs.context_snapshot,'$.languagePlan.speakingLocale')='text' AND
            s.sensitivity<>'normal')
          OR NOT (${languageSnapshotMatchesSql})))
      OR (ai_jobs.language_plan=0 AND (
          (CASE WHEN s.legacy_track IS NULL OR ai_jobs.adaptive=1
        THEN (${primarySnapshotSql(true, 's.learner_id', 's.id')})
        ELSE (${primarySnapshotSql(false, 's.learner_id', 's.id')}) END)
        IS NOT json_extract(c.value,'$.slot.openPrimaryLessonId')
      OR ((s.legacy_track IS NULL OR ai_jobs.adaptive=1) AND (NOT EXISTS (
        SELECT 1 FROM learning_lessons l WHERE l.user_id=s.learner_id AND l.subject_id=s.id AND l.slot='primary'
          AND l.package_version IN ('2','3') AND (${primaryBlocksDailySql(true)})
      )) IS NOT json_extract(c.value,'$.slot.eligibleForPrimary'))
      OR (SELECT CASE WHEN completed_at IS NULL THEN id END FROM learning_lessons
        WHERE user_id=s.learner_id AND subject_id=s.id AND slot='review'
        ORDER BY assigned_date DESC,updated DESC,id DESC LIMIT 1)
        IS NOT json_extract(c.value,'$.slot.openReviewSetId')))
  )`;

const journeyContextMatchesSql = `ai_jobs.journey_version=1
  AND json_extract(ai_jobs.context_snapshot,'$.languagePlan.protocol')=2
  AND json_extract(ai_jobs.context_snapshot,'$.languagePlan.subjectId')=ai_jobs.subject_id
  AND json_extract(ai_jobs.context_snapshot,'$.languagePlan.cutoff')=?
  AND json_array_length(ai_jobs.context_snapshot,'$.subjects')=1
  AND EXISTS(SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id
      AND s.status='active' AND u.status='active' AND s.system_kind IS NOT 'explore'
      AND s.learning_purpose='language' AND s.sensitivity='normal'
      AND s.target_language=json_extract(ai_jobs.context_snapshot,'$.languagePlan.targetLanguage')
      AND s.revision=json_extract(ai_jobs.context_snapshot,'$.subjects[0].revision'))
  AND (json_type(ai_jobs.context_snapshot,'$.languagePlan.priority')='null' OR (${journeyApplyEligibleSql}))`;

// Older SQLite versions disagreed on whether JSON from a scalar subquery was
// text or an array. Keep every field in the original comparison, including the
// frozen snapshot, while accepting either encoding of these two nested arrays.
function preparedEvidenceGuard(job: Job) {
  if (!job.ref_id) return {sql:'',bindings:[]};
  const field = "json_extract(ai_jobs.context_snapshot,'$.goalAssignment.priorEvidence')";
  const stored = JSON.parse(job.context_snapshot ?? '{}')?.goalAssignment?.priorEvidence;
  let canonical = stored;
  try {
    const evidence = JSON.parse(stored);
    const items = typeof evidence[5] === 'string' ? JSON.parse(evidence[5]) : evidence[5];
    evidence[5] = items.map((item: unknown[]) => {
      if (typeof item[1] === 'string') item[1] = JSON.parse(item[1]);
      return item;
    });
    canonical = JSON.stringify(evidence);
  } catch {
    return {sql:'AND 0',bindings:[]};
  }
  return {sql:`AND ${field}=? AND (${goalPreparedEvidenceSql('ai_jobs.ref_id','ai_jobs.learner_id','ai_jobs.subject_id')})=?`,
    bindings:[stored,canonical] as string[]};
}

/** Compile the version-specific guard so the legacy predicates do not increase D1 expression depth. */
export function dailyContextGuard(job: Job, applying = false) {
  const cutoff = cutoffFor(job.learning_day);
  if (job.assignment_protocol === 1) {
    const submission = "json_extract(ai_jobs.context_snapshot,'$.goalAssignment.cutoffPolicy')='submission'";
    const snapshot = (usesSubmission: boolean) => primarySnapshotSql(usesSubmission,'s.learner_id','s.id');
    const evidence = preparedEvidenceGuard(job);
    const recovering = isGoalTimeoutChild(job);
    const recovery = recovering ? {
      sql: `AND (${goalTimeoutDaySql('?','?')}
        AND ai_jobs.lease_client_id IS '${openAiLeaseClientId}'
        AND ai_jobs.lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
        AND ai_jobs.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
        AND ai_jobs.assignment_call_serial=ai_jobs.openai_calls AND ai_jobs.openai_calls${applying ? '=1' : '<=1'}
        AND json_extract(ai_jobs.context_snapshot,'$.subjects[0].slot.eligibleForPrimary') IS 1
        AND EXISTS(WITH parent AS MATERIALIZED (
          SELECT j.id FROM ai_jobs j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
          JOIN user u ON u.id=s.learner_id WHERE (${goalTimeoutParentMatchSql('ai_jobs')})
          AND (${goalTimeoutParentSql}) AND ${noOtherGoalDailySql(',ai_jobs.id')}
        ) SELECT 1 FROM parent))`,
      bindings:[cutoff,nextBerlinCutoff(job.learning_day)],
    } : {sql:isDailyReplacement(job) && !applying ? 'AND NOT '+unmarkedGoalTimeoutChildSql('ai_jobs') : '',bindings:[]};
    return {sql:`json_extract(ai_jobs.context_snapshot,'$.goalAssignment.protocol')=1
      AND json_extract(ai_jobs.context_snapshot,'$.subjects[0].subjectId')=ai_jobs.subject_id
      ${evidence.sql}
      ${recovery.sql}
      AND NOT (${pendingPrimaryAssessmentSql}) AND EXISTS(
        ${recovering ? 'WITH eligible_book AS MATERIALIZED (' : ''}
        SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
        CROSS JOIN (SELECT ? AS day,? AS cutoff) cfg
        WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id AND s.status='active' AND u.status='active'
          AND s.system_kind IS NOT 'explore' AND (s.legacy_track IS NULL OR s.ai_enabled=1)
          AND s.revision=json_extract(ai_jobs.context_snapshot,'$.subjects[0].revision')
          AND ${revisitCurriculumMatchesSql}
          AND (CASE WHEN ${submission} THEN (${snapshot(true)}) ELSE (${snapshot(false)}) END)
            IS json_extract(ai_jobs.context_snapshot,'$.subjects[0].slot.openPrimaryLessonId')
          AND (${goalPrimaryAvailableSql('s.learner_id','s.id','cfg.day','cfg.cutoff',submission)})
            IS json_extract(ai_jobs.context_snapshot,'$.subjects[0].slot.eligibleForPrimary')
        ${recovering ? ') SELECT 1 FROM eligible_book' : ''})`,
      bindings:[...evidence.bindings,...recovery.bindings,job.learning_day,cutoff]};
  }
  if (isDailyReplacement(job) && job.language_plan===0) return {
    sql:`${dailyContextMatchesSql} AND (NOT ${ordinaryReplacementSql('ai_jobs')} OR (
      ${ordinaryReplacementLineageSql}
      AND json_extract(ai_jobs.context_snapshot,'$.subjects[0].slot.eligibleForPrimary') IS 1
      AND strftime('%Y-%m-%dT%H:%M:%fZ','now')>=?
      AND strftime('%Y-%m-%dT%H:%M:%fZ','now')<?
      AND ai_jobs.lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND ai_jobs.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
    bindings:[job.learning_day,cutoff,cutoff,nextBerlinCutoff(job.learning_day)],
  };
  return job.journey_version===1
    ? {sql:journeyContextMatchesSql,bindings:[cutoff]}
    : {sql:dailyContextMatchesSql,bindings:[job.learning_day,cutoff]};
}

export async function assertDailyContext(db: EvidenceDb, job: Job) {
  const {sql,bindings}=dailyContextGuard(job);
  const current = await db.prepare(`SELECT 1 FROM ai_jobs WHERE ${sql}
    AND id=? AND status='leased' AND lease_token_sha256=?`)
    .bind(...bindings, job.id, job.lease_token_sha256).first();
  if (!current) throw new DailyContextChanged();
}

const canReplanLanguageSql = `ai_jobs.language_plan=1 AND ai_jobs.lease_count<3
  AND ai_jobs.openai_calls<${openAiCallLimitSql('ai_jobs')}
  AND NOT EXISTS(SELECT 1 FROM language_assignments a WHERE a.job_id=ai_jobs.id)
  AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.origin_job_id=ai_jobs.id)`;

/** Rebuild the same job from a new snapshot while the lease and call budget allow it. */
export async function finishStaleDailyLease(db: EvidenceDb, job: Job, now = new Date()) {
  const stamp = now.toISOString();
  const canRetry = isGoalTimeoutChild(job) ? '0' :
    `(ai_jobs.language_plan=0 AND openai_calls=0 AND NOT ${ordinaryReplacementSql('ai_jobs')})
    OR (${canReplanLanguageSql})`;
  const saved = await db.prepare(`UPDATE ai_jobs SET
    status=CASE WHEN ${canRetry} THEN 'queued' ELSE 'failed' END,
    finished_at=CASE WHEN ${canRetry} THEN NULL ELSE ? END, error=?, updated_at=?,
    lease_token_sha256=NULL, lease_expires_at=NULL
    WHERE id=? AND status='leased' AND lease_token_sha256=? AND apply_token IS NULL AND expires_at>?
      AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)
    RETURNING status`).bind(stamp,dailyContextChangedMessage,stamp,job.id,job.lease_token_sha256,stamp).first<{status:string}>();
  if (!saved) throw new ApiError(409, 'Lease vừa thay đổi.');
  return saved;
}

export async function finishStalePreparedDaily(db: EvidenceDb, job: Job, preparedHash: string, now: Date,
  reason: 'daily_context_changed' | 'prepared_audio_missing' = 'daily_context_changed') {
  const stamp = now.toISOString();
  const message = reason==='prepared_audio_missing' ? 'Thiếu một giọng trong bản soạn; cần soạn lại các kỹ năng còn sẵn sàng.' : dailyContextChangedMessage;
  return db.batch([
    db.prepare(`UPDATE ai_jobs SET status=CASE WHEN ${canReplanLanguageSql} THEN 'queued' ELSE 'failed' END,
      finished_at=CASE WHEN ${canReplanLanguageSql} THEN NULL ELSE ? END,
      result_hash=CASE WHEN ${canReplanLanguageSql} THEN NULL ELSE ? END,
      outcome=json_patch(json_object('reason',?),CASE
        WHEN journey_version=1 THEN json_object('languagePlanProtocol',1,'languageJourneyProtocol',1)
        WHEN language_plan=1 THEN json_object('languagePlanProtocol',1)
        WHEN assignment_protocol=1 THEN json_object('goalAssignment',json_object('protocol',1))
        ELSE '{}' END),
      error=?,updated_at=?,lease_token_sha256=NULL,lease_expires_at=NULL
      WHERE id=? AND status='leased' AND apply_token IS NULL AND expires_at>?
      AND EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=ai_jobs.id AND p.result_hash=?)`)
      .bind(stamp,preparedHash,reason,message,stamp,job.id,stamp,preparedHash),
    db.prepare(`DELETE FROM prepared_daily_plans WHERE job_id=? AND result_hash=?
      AND EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=prepared_daily_plans.job_id AND
        ((j.status='queued' AND j.error=? AND j.updated_at=?) OR (j.status='failed' AND j.result_hash=prepared_daily_plans.result_hash)))`)
      .bind(job.id,preparedHash,message,stamp),
  ]);
}
