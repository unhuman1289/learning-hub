export type AssessmentState = 'handoff' | 'grading' | 'incomplete' | 'ready';

export const assessmentKey = (learner: string, submission: string) => 'assess:submission:' + learner + ':' + submission;
export const assessmentKeySql = (s: string) => `'assess:submission:' || ${s}.learner_id || ':' || ${s}.id`;
export const assessmentIdentitySql = (job: string, submission: string, subject: string) =>
  `${job}.kind='assess' AND ${job}.purpose='submission'
    AND ${job}.learner_id=${submission}.learner_id AND ${job}.subject_id=${subject}
    AND ${job}.ref_id=${submission}.id AND ${job}.dedupe_key=(${assessmentKeySql(submission)})`;

export const mustUseLatestAssessmentSql = (submission: string, subject: string, jobId: string) =>
  `(EXISTS(SELECT 1 FROM assessment_work w WHERE w.submission_id=${submission}.id
    AND w.learner_id=${submission}.learner_id AND w.subject_id=${subject}
    AND w.legacy_adopted=1 AND (w.job_id IS NULL OR w.job_id=${jobId}))
  OR (${submission}.ai_job_id IS NULL AND EXISTS(SELECT 1 FROM ai_jobs legacy_job
    WHERE legacy_job.id=${jobId} AND ${assessmentIdentitySql('legacy_job', submission, subject)})))`;

// The unique key also resolves a valid job when the physical submission link is missing or stale.
export const assessmentJoins = (s: string, subject: string) => `
  LEFT JOIN ai_jobs assess_job ON ${assessmentIdentitySql('assess_job', s, subject)}
  LEFT JOIN assessment_work assess_work ON assess_work.submission_id=${s}.id
    AND assess_work.learner_id=${s}.learner_id AND assess_work.lesson_id=${s}.lesson_id
    AND assess_work.subject_id=${subject}`;

export const assessmentJobActiveSql = `assess_job.status IN ('queued','leased')
  AND assess_job.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
export const assessmentJobStatusSql = `CASE
  WHEN assess_job.status IN ('queued','leased') AND NOT (${assessmentJobActiveSql}) THEN 'expired'
  ELSE assess_job.status END`;
export const legacyAssessmentSeconds = 129600;
export const legacyAssessmentWindowSql = (submission: string) => `${submission}.ai_job_id IS NULL
  AND ${submission}.status IN ('grading','deferred')
  AND ${submission}.created_at>strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('now')-${legacyAssessmentSeconds},'unixepoch')
  AND unixepoch(${submission}.created_at)+${legacyAssessmentSeconds}>unixepoch('now')`;
const handoffActiveSql = `assess_job.id IS NULL AND assess_work.phase='handoff'
  AND assess_work.handoff_deadline>unixepoch('now')`;
export const unclaimedAssessmentSql = (submission: string) =>
  `assess_job.id IS NULL AND assess_work.seq IS NULL AND (${legacyAssessmentWindowSql(submission)})`;
export const assessmentActiveSql = (submission: string) =>
  `((${assessmentJobActiveSql}) OR (${handoffActiveSql}) OR (${unclaimedAssessmentSql(submission)}))`;
export const missingAssessmentGradeSql = (a: string) => `${a}.status<>'void' AND NOT EXISTS(
  SELECT 1 FROM grades current_grade WHERE current_grade.id=${a}.current_grade_id AND current_grade.attempt_id=${a}.id
)`;

export const latestPendingAttemptSql = (attempt: string) => `${attempt}.status='pending'
  AND ${attempt}.current_grade_id IS NULL
  AND NOT EXISTS(SELECT 1 FROM attempts newer WHERE newer.lesson_id=${attempt}.lesson_id
    AND newer.item_id=${attempt}.item_id AND newer.learner_id=${attempt}.learner_id
    AND newer.attempt_no>${attempt}.attempt_no)`;

// SQLite gives all uses of 'now' inside one statement the same clock reading.
export const attemptAssessmentSql = (attempt: string) => `CASE
  WHEN NOT (${missingAssessmentGradeSql(attempt)}) THEN 'ready'
  WHEN ${assessmentJobActiveSql} THEN 'grading'
  WHEN (${handoffActiveSql}) OR (${unclaimedAssessmentSql('s')}) THEN 'handoff'
  ELSE 'incomplete' END`;
