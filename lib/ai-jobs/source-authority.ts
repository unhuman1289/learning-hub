import { ApiError } from '../api-error.ts';
import { sourceHoldMessage } from '../subjects/source-scope.ts';

export const sourceLimitMessage = 'Sổ có nhiều hơn 6 nguồn hoặc tài liệu vượt giới hạn của một lượt soạn.';
export const sourceReadMessage = 'Sổ chưa có nguồn đã đọc toàn văn hoặc một phần để soạn bài đọc.';

export class NotebookSourceHold extends ApiError {
  readonly subjectId: string;
  readonly versionSeq: number | null;

  constructor(subjectId: string, message = sourceHoldMessage, versionSeq: number | null = null) {
    super(409, message);
    this.subjectId = subjectId;
    this.versionSeq = versionSeq;
  }
}

// A per-request choice belongs to the exact request, learner and notebook. For
// requests without a notebook (Khám phá), there is no notebook override.
export const requestSourceScopeSql = (job: string, subject: string) => `(
  SELECT json_extract(r.metadata,'$.sourceScope') FROM learner_requests r
  WHERE ${job}.purpose='request' AND r.id=${job}.ref_id
    AND r.learner_id=${job}.learner_id AND r.subject_id=${subject}.id
    AND r.kind IN ('extra_practice','explore')
)`;

export const effectiveSourceScopeSql = (job: string, subject: string) =>
  `coalesce(${requestSourceScopeSql(job,subject)},${subject}.source_scope,'supplemental')`;

export const supplementalGoalAudioSql = (job: string, subject: string) =>
  `${subject}.source_scope_review_pending=0 AND ${effectiveSourceScopeSql(job, subject)}='supplemental'`;

export const jobSubjectScopeSql = (job: string, subject: string) => `
  ${subject}.learner_id=${job}.learner_id AND
  (${subject}.id=${job}.subject_id OR (${job}.subject_id IS NULL AND ${job}.purpose='daily'
    AND ${subject}.status='active' AND ${subject}.system_kind IS NOT 'explore'))`;

export const notebookSourceJobSql = (job: string) => `(${job}.kind='plan' AND EXISTS(
  SELECT 1 FROM subjects scoped WHERE ${jobSubjectScopeSql(job,'scoped')}
    AND ${effectiveSourceScopeSql(job,'scoped')}='notebook'
))`;

export const sourceScopeUnchangedSql = `(ai_jobs.kind<>'plan' OR NOT EXISTS(
  SELECT 1 FROM subjects scoped
  WHERE ${jobSubjectScopeSql('ai_jobs','scoped')}
    AND (scoped.source_scope_review_pending=1 OR ${effectiveSourceScopeSql('ai_jobs','scoped')} IS NOT coalesce((
      SELECT json_extract(c.value,'$.sourceScope') FROM json_each(ai_jobs.context_snapshot,'$.subjects') c
      WHERE json_extract(c.value,'$.subjectId')=scoped.id
    ),'supplemental'))
))`;
