import { managedItemFormats } from '../subjects/item-kinds.ts';
import type { AssessContext, PlanContext } from '../contracts/ai-common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import type { Job } from './context/common.ts';
import { ApiError } from '../api-error.ts';
import { DailyContextChanged } from './daily-context.ts';

// Existing boundary for external revision 2 processing. This is separate from
// notebook level, supported exercise formats and permission to read saved work.
export const managedWrittenDisclosureSql = `EXISTS(SELECT 1 FROM learner_settings ls JOIN user u ON u.id=ls.user_id
  WHERE ls.user_id=? AND ls.role='adult' AND u.status='active')`;

export function managedWrittenFormats(subject: Pick<PlanContext['subjects'][number], 'sensitivity' | 'limits' | 'framework'>) {
  if (subject.sensitivity === 'normal') return managedItemFormats(subject.limits.itemKinds, subject.framework?.key);
}

export function managedEngineSubject(context: PlanContext, subjectId: string) {
  if (!context.managedEngineSubjectIds?.includes(subjectId) && context.managedEngineSubjectId !== subjectId) return false;
  const subject = context.subjects.find(entry => entry.subjectId === subjectId);
  return !!subject && !!managedWrittenFormats(subject);
}

export function managedLanguageReader(context: PlanContext, subjectId: string, lane: string) {
  return context.languagePlan?.protocol === 1 && (lane === 'read' || lane === 'write') &&
    context.languagePlan?.recallTarget?.lane !== lane && managedEngineSubject(context, subjectId);
}

export function managedExtraSubject(context: PlanContext, grant = context.managedEngineExtra) {
  if (!grant || grant.version !== 1 || grant.jobId !== context.jobId || context.purpose !== 'request' ||
      context.explorations.length !== 1 || context.languagePlan || context.errorRevisitTarget ||
      context.goalAssignment?.speaking || context.goalAssignment?.dueRecall || context.goalAssignment?.listen ||
      context.adaptive?.listening?.max ||
      (context.adaptive && !['learn', 'practice', 'personal'].includes(context.adaptive.mode))) return;
  const [request] = context.explorations;
  if (grant.kind !== 'extra_practice' || request.kind !== grant.kind || request.focus ||
      request.requestId !== grant.requestId || request.subjectId !== grant.subjectId) return;
  const subject = context.subjects.find(entry => entry.subjectId === grant.subjectId);
  if (subject?.revision === grant.subjectRevision && managedWrittenFormats(subject)) return subject;
}

export function managedWrittenGuard(job: Job, context: PlanContext | AssessContext, issuance?: string) {
  if ('subjects' in context && (context.managedEngineSubjectId || context.managedEngineSubjectIds?.length)) {
    if (issuance !== 'true') return {sql: '0', bindings: []};
    const ids = new Set([...(context.managedEngineSubjectIds ?? []), ...(context.managedEngineSubjectId ? [context.managedEngineSubjectId] : [])]);
    const notebooks = context.subjects.filter(s => ids.has(s.subjectId));
    if (notebooks.length !== ids.size || !notebooks.every(managedWrittenFormats)) return {sql: '0', bindings: []};
    return {
      sql: `${managedWrittenDisclosureSql} AND NOT EXISTS(SELECT 1 FROM json_each(?) expected WHERE NOT EXISTS(
        SELECT 1 FROM subjects s WHERE s.id=json_extract(expected.value,'$[0]') AND s.learner_id=ai_jobs.learner_id
          AND s.revision=json_extract(expected.value,'$[1]') AND s.status='active' AND s.sensitivity='normal'))`,
      bindings: [job.learner_id, JSON.stringify(notebooks.map(s => [s.subjectId, s.revision]))],
    };
  }
  if ('engineRevision' in context && context.engineRevision === 2) {
    return {
      sql: `${managedWrittenDisclosureSql} AND EXISTS(
        SELECT 1 FROM submissions sub JOIN learning_lessons l ON l.id=sub.lesson_id AND l.user_id=sub.learner_id
        JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id
        WHERE sub.id=ai_jobs.ref_id AND sub.learner_id=ai_jobs.learner_id AND sub.engine_revision=2
          AND l.id=? AND s.sensitivity='normal')`,
      bindings: [job.learner_id, context.lesson.lessonId],
    };
  }
  return {sql: '1', bindings: []};
}

export async function assertManagedWrittenCurrent(db: EvidenceDb, job: Job, context: PlanContext | AssessContext, issuance?: string) {
  const guard = managedWrittenGuard(job, context, issuance);
  if (guard.sql !== '1' &&
      !await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND context_hash=? AND (${guard.sql})`)
        .bind(job.id, job.context_hash, ...guard.bindings).first()) {
    if (job.kind === 'plan') throw new DailyContextChanged();
    throw new ApiError(409, 'Sổ hoặc quyền xử lý bài vừa thay đổi.');
  }
}

// Both written and listening extras require the owner to have requested this job.
export function scopedExtraRequestSql(job = 'ai_jobs') {
  return `r.id=${job}.ref_id AND r.job_id=${job}.id
    AND r.learner_id=${job}.learner_id AND r.subject_id=${job}.subject_id AND r.created_by=r.learner_id
    AND r.kind='extra_practice' AND r.status IN ('queued','in_job') AND r.result_lesson_id IS NULL`;
}

// Use the same current authority predicates at context issuance, call reservation and commit.
export function managedExtraGuard(job: Job, context: PlanContext, issuance: string | undefined, grant = context.managedEngineExtra) {
  if (!grant) return { sql: '1', bindings: [] };
  if (issuance !== 'true' || !managedExtraSubject(context, grant) || job.id !== grant.jobId) return { sql: '0', bindings: [] };
  return {
    sql: `ai_jobs.kind='plan' AND ai_jobs.purpose='request' AND ai_jobs.language_plan=0
      AND ai_jobs.ref_id=? AND ai_jobs.subject_id=? AND ai_jobs.learner_id=?
      AND ${managedWrittenDisclosureSql}
      AND EXISTS(SELECT 1 FROM learner_requests r JOIN subjects s ON s.id=r.subject_id AND s.learner_id=r.learner_id
        WHERE ${scopedExtraRequestSql()}
        AND json_extract(r.metadata,'$.mode') IS ? AND json_extract(r.metadata,'$.focus') IS NULL
        AND s.revision=? AND s.status='active' AND s.sensitivity='normal' AND s.system_kind IS NOT 'explore')`,
    bindings: [grant.requestId, grant.subjectId, job.learner_id, job.learner_id, grant.mode, grant.subjectRevision],
  };
}

export async function assertManagedExtraCurrent(db: EvidenceDb, job: Job, context: PlanContext, issuance?: string) {
  if (!context.managedEngineExtra) return;
  const guard = managedExtraGuard(job, context, issuance);
  if (!await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND ${guard.sql}`).bind(job.id, ...guard.bindings).first())
    throw new ApiError(409, 'Sổ hoặc quyền cấp bài thêm vừa thay đổi.');
}

export function managedEngineSeal(db: EvidenceDb, input: {
  lessonId: string; jobId: string; token: string; learnerId: string; subjectId: string; goal: boolean;
}) {
  const {lessonId,jobId,token,learnerId,subjectId,goal} = input;
  const gate = 'EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)';
  return [
    db.prepare(`INSERT INTO lesson_engine_seals(lesson_id,goal_metadata_hash)
      SELECT l.id,${goal ? "g.metadata_hash" : "''"} FROM learning_lessons l
      ${goal ? 'JOIN goal_assignments g ON g.lesson_id=l.id AND g.job_id=l.origin_job_id' : ''}
      WHERE l.id=? AND l.origin_job_id=? AND ${gate}`).bind(lessonId,jobId,jobId,token),
    db.prepare(`INSERT INTO ai_apply_guards(token,valid)
      SELECT ?,EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=?)
        AND ${managedWrittenDisclosureSql}
        AND EXISTS(SELECT 1 FROM subjects WHERE id=? AND learner_id=? AND status='active' AND sensitivity='normal')
      WHERE ${gate}`).bind(token+':engine:'+lessonId,lessonId,learnerId,subjectId,learnerId,jobId,token),
  ];
}
