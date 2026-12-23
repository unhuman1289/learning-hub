import { openAiLeaseClientId } from './assessment-recovery.ts';
import { replaceableDailySql } from './daily-timeout.ts';
import { cutoffFor, nextBerlinCutoff } from '../daily-policy.ts';
import { assessmentActiveSql, assessmentJoins } from './assessment-status.ts';
import { goalDailyEligibilitySql, goalDailyWriterPredicate, type GoalWriterBindings } from './goal-policy.ts';
import { primarySnapshotSql } from './daily-eligibility.ts';

// The old reader still recognizes the :r1 slot, and ref_id remains a lesson ID.
export const goalTimeoutSuffix = ':goal-timeout:r1';
export const goalTimeoutDiagnostic = 'Goal daily: OpenAI request timed out';
export const goalPreSendDiagnostic = 'Goal daily: verified before provider send';
export const goalPersistenceReserveMs = 30_000;
export const goalProviderMinMs = 90_000;
export const goalTimeoutBookSql = `s.legacy_track IS NULL AND s.system_kind IS NULL AND s.learning_purpose='knowledge'`;
export const goalKnowledgeDailySql = (job: string) => `(${job}.kind='plan' AND ${job}.purpose='daily'
  AND ${job}.trigger='scheduled' AND ${job}.assignment_protocol=1 AND ${job}.adaptive=1
  AND ${job}.language_plan=0 AND ${job}.journey_version=0 AND ${job}.lease_client_id IS '${openAiLeaseClientId}'
  AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=${job}.subject_id AND s.learner_id=${job}.learner_id
    AND ${goalTimeoutBookSql}))`;
export const goalDailyParentKeySql = (job: string) =>
  `${job}.dedupe_key='plan:daily:'||${job}.learner_id||':'||${job}.subject_id||':'||${job}.learning_day`;
export const nativeGoalTimeoutSql = `j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled'
  AND j.assignment_protocol=1 AND j.language_plan=0 AND j.lease_client_id IS '${openAiLeaseClientId}'
  AND ((j.error IS '${goalTimeoutDiagnostic}' AND j.openai_calls=1 AND j.assignment_call_serial=1)
    OR (j.error IS '${goalPreSendDiagnostic}' AND j.openai_calls=0 AND j.assignment_call_serial=0))`;

export const goalTimeoutParentSql = `(${nativeGoalTimeoutSql}) AND (${replaceableDailySql})
  AND (${goalTimeoutBookSql}) AND s.source_scope_review_pending=0 AND s.status='active' AND u.status='active'
  AND (s.source_scope IS NOT 'notebook' OR EXISTS(SELECT 1 FROM knowledge_versions WHERE status='active'))
  AND j.status='failed' AND j.journey_version=0 AND j.adaptive=1 AND j.speech_calls=0
  AND j.validation_failures=0 AND j.apply_token IS NULL AND j.outcome IS NULL AND j.result_hash IS NULL
  AND j.lease_token_sha256 IS NULL AND j.lease_expires_at IS NULL AND j.finished_at IS NOT NULL
  AND j.dedupe_key='plan:daily:'||j.learner_id||':'||j.subject_id||':'||j.learning_day
  AND json_extract(j.runner,'$.goalAssignmentProtocol')=1
  AND json_extract(j.context_snapshot,'$.goalAssignment.protocol')=1
  AND json_extract(j.context_snapshot,'$.goalAssignment.cutoffPolicy')='submission'
  AND json_extract(j.context_snapshot,'$.subjects[0].subjectId')=j.subject_id
  AND json_extract(j.context_snapshot,'$.subjects[0].slot.eligibleForPrimary') IS 1
  AND json_array_length(j.context_snapshot,'$.subjects')=1
  AND s.revision=json_extract(j.context_snapshot,'$.subjects[0].revision')
  AND (${primarySnapshotSql(true,'s.learner_id','s.id')})
    IS json_extract(j.context_snapshot,'$.subjects[0].slot.openPrimaryLessonId')
  AND (s.source_scope IS 'notebook')=(json_extract(j.context_snapshot,'$.subjects[0].sourceScope') IS 'notebook')
  AND (s.source_scope IS NOT 'notebook' OR EXISTS(SELECT 1 FROM knowledge_versions
    WHERE status='active' AND seq=json_extract(j.context_snapshot,'$.knowledge.versionSeq')))
  AND j.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
  AND (j.error IS NOT '${goalPreSendDiagnostic}' OR NOT EXISTS(SELECT 1 FROM learning_lessons present
    WHERE present.user_id=j.learner_id AND present.subject_id=j.subject_id AND present.slot='primary'
      AND present.assigned_date>=j.learning_day))
  AND NOT EXISTS(SELECT 1 FROM goal_assignments g WHERE g.job_id=j.id)
  AND NOT EXISTS(SELECT 1 FROM language_assignments a WHERE a.job_id=j.id)`;

export const noOtherGoalDailySql = (except: string) => `NOT EXISTS(SELECT 1 FROM ai_jobs other
  WHERE other.learner_id=j.learner_id AND other.subject_id=j.subject_id AND other.learning_day=j.learning_day
    AND other.kind='plan' AND other.purpose='daily' AND other.id NOT IN (j.id${except}))`;

export const goalTimeoutDaySql = (start: string, end: string) => `
  strftime('%Y-%m-%dT%H:%M:%fZ','now')>=${start} AND strftime('%Y-%m-%dT%H:%M:%fZ','now')<${end}`;

export function goalTimeoutAdmission(env: GoalWriterBindings & {OPENAI_ENABLED?:string;ADAPTIVE_PILOT_SUBJECT_ID?:string},
  day: string, learner: string, subject: string, parent: string) {
  const writer = goalDailyWriterPredicate(env,day);
  const ctes = `WITH cfg AS (SELECT ? AS day,? AS cutoff,? AS end,? AS pilot), eligible AS MATERIALIZED (
      SELECT s.id,s.learner_id FROM subjects s JOIN user u ON u.id=s.learner_id CROSS JOIN cfg
      WHERE s.learner_id=? AND s.id=? AND ?=1 AND (${writer.sql})
        AND (${goalTimeoutDaySql('cfg.cutoff','cfg.end')}) AND (${goalDailyEligibilitySql('cfg.day','cfg.cutoff','cfg.pilot')})
    ), timeout_parent AS MATERIALIZED (
      SELECT j.id,j.dedupe_key,${goalPriorBasisSql('j')} AS prior_lesson_id FROM ai_jobs j JOIN eligible e ON e.id=j.subject_id AND e.learner_id=j.learner_id
      JOIN subjects s ON s.id=e.id JOIN user u ON u.id=e.learner_id CROSS JOIN cfg
      WHERE j.id=? AND j.learning_day=cfg.day
        AND (j.error IS NOT '${goalPreSendDiagnostic}' OR j.expires_at>=
          strftime('%Y-%m-%dT%H:%M:%fZ','now','+${(goalPersistenceReserveMs + goalProviderMinMs)/1000} seconds'))
        AND (${goalTimeoutParentSql}) AND ${noOtherGoalDailySql('')}
        AND NOT (${pendingDailyAssessmentSql('j', goalPriorBasisSql('j'))})
    )`;
  return {
    ctes, sql:ctes+' SELECT id,dedupe_key FROM timeout_parent',
    bindings: [day,cutoffFor(day),nextBerlinCutoff(day),env.ADAPTIVE_PILOT_SUBJECT_ID ?? '',learner,subject,
      Number(env.OPENAI_ENABLED==='true'),...writer.bindings,parent],
  };
}

export const pendingDailyAssessmentSql = (job: string, prior: string) => `EXISTS (
  SELECT 1 FROM submissions sub ${assessmentJoins('sub',job+'.subject_id')}
  WHERE sub.lesson_id=(${prior}) AND sub.learner_id=${job}.learner_id AND ${assessmentActiveSql('sub')})`;

export const goalTimeoutChildSql = (job: string) => `(${job}.assignment_protocol=1 AND ${job}.kind='plan'
  AND ${job}.purpose='daily' AND ${job}.trigger='scheduled'
  AND ${job}.dedupe_key LIKE '%${goalTimeoutSuffix}')`;

export function isGoalTimeoutChild(job: {
  assignment_protocol?: number; kind: string; purpose: string; trigger: string; dedupe_key?: string;
}) {
  return job.assignment_protocol===1 && job.kind==='plan' && job.purpose==='daily' && job.trigger==='scheduled' &&
    !!job.dedupe_key?.endsWith(goalTimeoutSuffix);
}

export const goalTimeoutParentMatchSql = (job: string, parent = 'j') => `${job}.ref_id IS (${goalPriorBasisSql(parent)})
  AND ${job}.dedupe_key=${parent}.dedupe_key||'${goalTimeoutSuffix}' AND ${job}.learner_id=${parent}.learner_id
  AND ${job}.subject_id=${parent}.subject_id AND ${job}.learning_day=${parent}.learning_day`;

// Generic failure and transport loss carry no evidence of provider non-acceptance.
export const heldGoalDailyParentSql = `j.assignment_protocol=1 AND j.kind='plan' AND j.purpose='daily'
  AND j.trigger='scheduled' AND j.lease_client_id='openai-staging' AND j.openai_calls>0
  AND j.status IN ('failed','expired') AND j.dedupe_key='plan:daily:'||j.learner_id||':'||j.subject_id||':'||j.learning_day
  AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=j.subject_id AND s.learner_id=j.learner_id AND ${goalTimeoutBookSql})
  AND (j.error IN ('${goalTimeoutDiagnostic}','OpenAI request timed out','OpenAI request transport failed')
    OR (j.error IS NULL OR (j.error NOT GLOB 'OpenAI HTTP [0-9][0-9][0-9]*'
      AND j.error NOT GLOB 'OpenAI response status: failed*'
      AND j.error NOT GLOB 'OpenAI response status: incomplete*'
      AND j.error NOT GLOB 'OpenAI response status: cancelled*' AND j.error NOT IN (
        'Đã dùng hết 2 lần gọi OpenAI; lượt xử lý không hoàn thành.',
        'OpenAI declined this response','OpenAI response was not valid JSON','OpenAI schema preparation failed'))))`;

export const unmarkedGoalTimeoutChildSql = (job: string) => `(${job}.assignment_protocol=1
  AND ${job}.kind='plan' AND ${job}.purpose='daily' AND ${job}.trigger='scheduled'
  AND ${job}.dedupe_key LIKE '%:r1' AND NOT ${goalTimeoutChildSql(job)}
  AND EXISTS(SELECT 1 FROM ai_jobs j WHERE j.dedupe_key||':r1'=${job}.dedupe_key
    AND j.learner_id=${job}.learner_id AND j.subject_id=${job}.subject_id AND j.learning_day=${job}.learning_day
    AND (${heldGoalDailyParentSql})))`;

// Prewarm records its submitted lesson explicitly. Midnight captured the previous primary.
const goalPriorBasisSql = (job: string) =>
  `coalesce(${job}.ref_id,json_extract(${job}.context_snapshot,'$.subjects[0].slot.openPrimaryLessonId'))`;
