import { listeningAuthoringRevision } from '../audio/listening-authoring.ts';
import { openAiLeaseClientId } from './assessment-recovery.ts';

export const openAiPlanTimeout = 'OpenAI request timed out';

// The consumer stored this exact diagnostic before timeout recovery was introduced.
const ordinaryBookShape = `s.legacy_track IS NULL AND s.system_kind IS NULL
  AND s.opening_protocol=0
  AND NOT EXISTS(SELECT 1 FROM ai_jobs goal WHERE goal.learner_id=s.learner_id
    AND goal.subject_id=s.id AND goal.assignment_protocol=1)`;

export const ordinaryTimeoutBookSql = `(${ordinaryBookShape}) AND s.learning_purpose='knowledge'`;
export const preparedSpeechBookSql = `(${ordinaryBookShape}) AND (s.learning_purpose IS NULL OR s.learning_purpose='knowledge')`;
// A stale measured preparation from an older writer has no durable speech
// decision. Hold that lineage, including already queued unlinked children.
export const ordinaryMeasuredParentSql = (row: string) => `${row}.kind='plan' AND ${row}.purpose='daily'
  AND ${row}.trigger='scheduled' AND ${row}.language_plan=0 AND ${row}.assignment_protocol=0
  AND ${row}.lease_client_id IS '${openAiLeaseClientId}'
  AND json_extract(CASE WHEN json_valid(${row}.runner) THEN ${row}.runner END,'$.listeningAuthoringRevision') IS ${listeningAuthoringRevision}
  AND json_extract(${row}.context_snapshot,'$.subjects[0].framework.key') IS 'de-cefr'
  AND json_extract(${row}.context_snapshot,'$.managedEngineListening') IS NULL`;

const speechRecoverySql = (row: string) => `(json_extract(${row}.outcome,'$.textOnly') IS 1 OR (
  json_extract(${row}.outcome,'$.reason') IS 'daily_context_changed'
  AND json_extract(${row}.outcome,'$.textOnly') IS NOT 0 AND ${ordinaryMeasuredParentSql(row)}))`;

export const recoveryBookSql = `((${ordinaryTimeoutBookSql}) OR ${speechRecoverySql('j')})`;

export const nativeDailyTimeoutSql = `j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled'
  AND j.assignment_protocol=0 AND j.language_plan=0 AND j.status='failed'
  AND j.adaptive=1 AND j.lease_client_id IS '${openAiLeaseClientId}' AND j.error IS '${openAiPlanTimeout}'`;

export const replaceableDailySql = `j.status IN ('failed','expired') AND j.dedupe_key NOT LIKE '%:r1'
  AND NOT (j.assignment_protocol=1 AND json_extract(j.outcome,'$.goalDailyNonDelivery') IS 'eligible_primary_missing')
  AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=j.id)
  AND NOT EXISTS(SELECT 1 FROM learning_lessons WHERE origin_job_id=j.id)
  AND coalesce(json_array_length(j.outcome,'$.extraLessonIds'),0)=0
  AND NOT EXISTS(SELECT 1 FROM json_each(j.outcome,'$.subjects') WHERE json_array_length(value,'$.lessonIds')>0)`;

// The caller binds j to the original and s to its notebook.
const availableOrdinaryParentSql = `(${recoveryBookSql})
  AND s.source_scope_review_pending=0
  AND (s.source_scope IS NOT 'notebook' OR EXISTS(SELECT 1 FROM knowledge_versions WHERE status='active'))
  AND j.apply_token IS NULL
  AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.user_id=j.learner_id
    AND l.subject_id=j.subject_id AND l.slot='primary' AND l.assigned_date>=j.learning_day)`;

const timeoutParentSql = `(${availableOrdinaryParentSql}) AND (${nativeDailyTimeoutSql}) AND (${replaceableDailySql})
  AND j.openai_calls=1 AND j.validation_failures=0 AND instr(j.dedupe_key,':manual:')=0
  AND j.outcome IS NULL AND j.result_hash IS NULL`;

export const ordinaryTimeoutRecoverableSql = `${timeoutParentSql}
  AND NOT EXISTS(SELECT 1 FROM ai_jobs other WHERE other.learner_id=j.learner_id
    AND other.subject_id=j.subject_id AND other.learning_day=j.learning_day
    AND other.kind='plan' AND other.purpose='daily' AND other.trigger='scheduled' AND other.id<>j.id)`;

export const genericOrdinaryParentSql = `(${availableOrdinaryParentSql}) AND (${replaceableDailySql})
  AND (NOT ${speechRecoverySql('j')} OR (json_extract(j.outcome,'$.textOnly') IS 1
    AND (${ordinaryMeasuredParentSql('j')}) AND (${preparedSpeechBookSql})
    AND json_extract(j.outcome,'$.reason') IN ('prepared_invalid','daily_context_changed')
    AND j.openai_calls=1 AND j.status='failed' AND j.result_hash IS NOT NULL))
  AND j.openai_calls<2 AND NOT (${nativeDailyTimeoutSql})`;

// These ref IDs distinguish strict owner-equivalent retries from generic midnight replacements.
const timeoutReplacementRefSql = (job: string) => `coalesce(${job}.ref_id GLOB 'job_*',0)`;
export const timeoutReplacementSql = (job: string) => `(${job}.kind='plan' AND ${job}.purpose='daily'
  AND ${job}.trigger='scheduled' AND ${job}.dedupe_key LIKE '%:r1' AND ${timeoutReplacementRefSql(job)})`;
export const ordinaryReplacementRef = 'daily-r1:';
const genericReplacementRefSql = (job: string) => `coalesce(${job}.ref_id GLOB '${ordinaryReplacementRef}job_*',0)`;

type ReplacementJob = {kind:string;purpose:string;trigger:string;dedupe_key?:string;ref_id:string|null};
export const isDailyReplacement = (job: ReplacementJob) =>
  job.kind==='plan' && job.purpose==='daily' && job.trigger==='scheduled' && !!job.dedupe_key?.endsWith(':r1');
export const isTimeoutReplacement = (job: ReplacementJob) => isDailyReplacement(job) && !!job.ref_id?.startsWith('job_');
export const isMarkedDailyReplacement = (job: ReplacementJob) => isDailyReplacement(job) &&
  (!!job.ref_id?.startsWith('job_') || !!job.ref_id?.startsWith(ordinaryReplacementRef));

export const ordinaryReplacementSql = (job: string) => `(${job}.kind='plan' AND ${job}.purpose='daily'
  AND ${job}.trigger='scheduled' AND ${job}.dedupe_key LIKE '%:r1' AND (
    ${timeoutReplacementRefSql(job)} OR ${genericReplacementRefSql(job)} OR
    EXISTS(SELECT 1 FROM ai_jobs parent WHERE parent.learner_id=${job}.learner_id
      AND parent.subject_id=${job}.subject_id AND parent.learning_day=${job}.learning_day
      AND ${speechRecoverySql('parent')}) OR
    (${job}.assignment_protocol=0 AND ${job}.language_plan=0 AND EXISTS(
      SELECT 1 FROM subjects s WHERE s.id=${job}.subject_id AND s.learner_id=${job}.learner_id AND ${ordinaryTimeoutBookSql}))))`;

function replacementParentMatchSql(job: string) {
  return `j.dedupe_key=substr(${job}.dedupe_key,1,length(${job}.dedupe_key)-3)
    AND j.subject_id=${job}.subject_id AND j.learner_id=${job}.learner_id AND j.learning_day=${job}.learning_day
    AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled' AND j.language_plan=0 AND j.assignment_protocol=0
    AND (json_extract(j.outcome,'$.textOnly') IS NOT 1 OR (
      ${job}.ref_id='${ordinaryReplacementRef}'||j.id AND ${job}.openai_calls IN (0,1)
      AND json_extract(${job}.context_snapshot,'$.tts') IS NULL))
    AND (NOT ${timeoutReplacementRefSql(job)} OR j.id=${job}.ref_id)
    AND (NOT ${genericReplacementRefSql(job)} OR ${job}.ref_id='${ordinaryReplacementRef}'||j.id)`;
}

export const ordinaryReplacementCallLimitSql = (job: string) => `coalesce((
  SELECT max(0,2-j.openai_calls) FROM ai_jobs j WHERE ${replacementParentMatchSql(job)}),0)`;

export const ordinaryReplacementLineageSql = `EXISTS(SELECT 1 FROM ai_jobs j JOIN subjects s
  ON s.id=j.subject_id AND s.learner_id=j.learner_id JOIN user u ON u.id=s.learner_id
  WHERE ${replacementParentMatchSql('ai_jobs')}
    AND ai_jobs.language_plan=0 AND ai_jobs.assignment_protocol=0 AND j.openai_calls+ai_jobs.openai_calls<=2
    AND s.status='active' AND u.status='active'
    AND CASE WHEN ${timeoutReplacementRefSql('ai_jobs')} THEN (${timeoutParentSql}) ELSE (${genericOrdinaryParentSql}) END
    AND NOT EXISTS(SELECT 1 FROM ai_jobs other WHERE other.learner_id=j.learner_id
      AND other.subject_id=j.subject_id AND other.learning_day=j.learning_day
      AND other.kind='plan' AND other.purpose='daily' AND other.trigger='scheduled' AND other.id NOT IN (j.id,ai_jobs.id)))`;
