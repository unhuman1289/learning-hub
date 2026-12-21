import { openAiLeaseClientId } from './assessment-recovery.ts';

export const openAiPlanTimeout = 'OpenAI request timed out';

// The consumer stored this exact diagnostic before timeout recovery was introduced.
export const ordinaryTimeoutBookSql = `s.legacy_track IS NULL AND s.system_kind IS NULL
  AND s.learning_purpose='knowledge' AND s.opening_protocol=0
  AND NOT EXISTS(SELECT 1 FROM ai_jobs goal WHERE goal.learner_id=s.learner_id
    AND goal.subject_id=s.id AND goal.assignment_protocol=1)`;

export const nativeDailyTimeoutSql = `j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled'
  AND j.assignment_protocol=0 AND j.language_plan=0 AND j.status='failed'
  AND j.adaptive=1 AND j.lease_client_id IS '${openAiLeaseClientId}' AND j.error IS '${openAiPlanTimeout}'`;

// The caller binds j to the original and s to its notebook.
const timeoutParentSql = `(${ordinaryTimeoutBookSql}) AND (${nativeDailyTimeoutSql})
  AND s.source_scope_review_pending=0
  AND (s.source_scope IS NOT 'notebook' OR EXISTS(SELECT 1 FROM knowledge_versions WHERE status='active'))
  AND j.openai_calls=1 AND j.validation_failures=0 AND j.dedupe_key NOT LIKE '%:r1' AND instr(j.dedupe_key,':manual:')=0
  AND j.outcome IS NULL AND j.result_hash IS NULL AND j.apply_token IS NULL
  AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=j.id)
  AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.origin_job_id=j.id OR
    (l.user_id=j.learner_id AND l.subject_id=j.subject_id AND l.slot='primary' AND l.assigned_date>=j.learning_day))`;

export const ordinaryTimeoutRecoverableSql = `${timeoutParentSql}
  AND NOT EXISTS(SELECT 1 FROM ai_jobs other WHERE other.learner_id=j.learner_id
    AND other.subject_id=j.subject_id AND other.learning_day=j.learning_day
    AND other.kind='plan' AND other.purpose='daily' AND other.trigger='scheduled' AND other.id<>j.id)`;

// Only this lane uses the original job ID as a daily plan's ref_id.
export const timeoutReplacementSql = (job: string) => `(${job}.kind='plan' AND ${job}.purpose='daily'
  AND ${job}.trigger='scheduled' AND ${job}.dedupe_key LIKE '%:r1' AND coalesce(${job}.ref_id GLOB 'job_*',0))`;

export const isTimeoutReplacement = (job: {kind:string; purpose:string; trigger:string; dedupe_key?:string; ref_id:string|null}) =>
  job.kind==='plan' && job.purpose==='daily' && job.trigger==='scheduled' &&
  !!job.dedupe_key?.endsWith(':r1') && !!job.ref_id?.startsWith('job_');

export const timeoutLineageSql = `EXISTS(SELECT 1 FROM ai_jobs j JOIN subjects s
  ON s.id=j.subject_id AND s.learner_id=j.learner_id JOIN user u ON u.id=s.learner_id
  WHERE j.id=ai_jobs.ref_id AND ai_jobs.dedupe_key=j.dedupe_key||':r1'
    AND j.subject_id=ai_jobs.subject_id AND j.learner_id=ai_jobs.learner_id AND j.learning_day=ai_jobs.learning_day
    AND ai_jobs.language_plan=0 AND ai_jobs.assignment_protocol=0 AND ai_jobs.openai_calls<=1
    AND s.status='active' AND u.status='active' AND ${timeoutParentSql}
    AND NOT EXISTS(SELECT 1 FROM ai_jobs other WHERE other.learner_id=j.learner_id
      AND other.subject_id=j.subject_id AND other.learning_day=j.learning_day
      AND other.kind='plan' AND other.purpose='daily' AND other.trigger='scheduled' AND other.id NOT IN (j.id,ai_jobs.id)))`;
