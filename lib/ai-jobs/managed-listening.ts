import type { LessonAudio } from '../audio/lesson.ts';
import { lessonPackageV3, maxLessonPackageBytes, type LessonPackage } from '../contracts/lesson-package-v3.ts';
import type { AssessContext, PlanContext } from '../contracts/ai-common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { issuedStimulus } from '../evidence/engine-revision-2.ts';
import type { Job } from './context/common.ts';
import { ApiError } from '../api-error.ts';
import { managedWrittenDisclosureSql, scopedExtraRequestSql } from './managed-engine.ts';

export const managedListeningCapability = 'lesson-engine-listening-v1';

type Grant = NonNullable<PlanContext['managedEngineListening']>;
const denied = { sql: '0', bindings: [] };
const unrestricted = { sql: '1', bindings: [] };
const selfRequestedExtraSql = `EXISTS(SELECT 1 FROM learner_requests r WHERE ${scopedExtraRequestSql()})`;

export function listeningRequestGuard(job: Job, context: PlanContext) {
  return job.purpose === 'request' && (context.goalAssignment?.listen || context.tts && context.adaptive?.listening?.max)
    ? { sql: selfRequestedExtraSql, bindings: [] } : unrestricted;
}

export async function selfRequestedListening(db: EvidenceDb, job: Job) {
  return !!await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND ${selfRequestedExtraSql}`).bind(job.id).first();
}

function listeningScope(job: Job, context: PlanContext): Grant['scope'] | undefined {
  if (!job.subject_id || job.kind !== 'plan' || job.id !== context.jobId || job.purpose !== context.purpose ||
      context.subjects.length !== 1 || context.subjects[0].subjectId !== job.subject_id ||
      context.errorRevisitTarget || context.goalAssignment?.speaking || context.goalAssignment?.dueRecall ||
      context.adaptive?.mode === 'challenge') return;
  const [request] = context.explorations;
  const knownExtra = job.purpose === 'request' && context.explorations.length === 1 &&
    request?.kind === 'extra_practice' && request.requestId === job.ref_id && request.subjectId === job.subject_id;
  if (context.goalAssignment?.listen && job.assignment_protocol === 1 && job.language_plan !== 1) {
    if (job.purpose === 'daily' && context.subjects[0].slot.eligibleForPrimary) return 'goal_primary';
    if (knownExtra) return 'goal_extra';
    return;
  }
  if (!context.tts || context.goalAssignment) return;
  const lane = context.languagePlan;
  if (job.purpose === 'daily' && job.language_plan === 1 && lane?.protocol === 1 && lane.listeningLocale &&
      lane.recallTarget?.lane !== 'listen' && lane.lanes.some(entry => entry.skill === 'listen' && entry.available))
    return 'language';
  if (!lane && job.language_plan !== 1 && context.adaptive?.listening?.max) {
    if (job.purpose === 'daily' && context.subjects[0].slot.eligibleForPrimary) return 'primary';
    if (knownExtra) return 'extra';
  }
}

export function managedListeningGuard(job: Job, context: PlanContext, enabled: string | undefined, grant = context.managedEngineListening) {
  if (!grant) return listeningRequestGuard(job,context);
  const scope = listeningScope(job, context);
  if (enabled !== 'true' || !scope || grant.version !== 1 || grant.scope !== scope || grant.jobId !== job.id ||
      grant.subjectId !== job.subject_id || grant.subjectRevision !== context.subjects[0].revision ||
      grant.requestId !== (scope.endsWith('extra') ? job.ref_id : null)) return denied;
  const extra = scope.endsWith('extra');
  if (extra && grant.requestMode === undefined) return denied;
  return {
    sql: `ai_jobs.kind='plan' AND ai_jobs.purpose=? AND ai_jobs.subject_id=? AND ai_jobs.learner_id=?
      AND coalesce(ai_jobs.language_plan,0)=? AND coalesce(ai_jobs.assignment_protocol,0)=?
      AND ${managedWrittenDisclosureSql}
      AND EXISTS(SELECT 1 FROM subjects s LEFT JOIN ai_subject_controls c ON c.subject_id=s.id
        WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id AND s.revision=?
        AND s.status='active' AND s.sensitivity='normal' AND s.system_kind IS NOT 'explore' AND coalesce(c.tts_enabled,1)=1)
      ${scope.startsWith('goal_') ? 'AND NOT EXISTS(SELECT 1 FROM guardians WHERE learner_id=ai_jobs.learner_id)' : ''}
      ${extra ? `AND ai_jobs.ref_id=? AND EXISTS(SELECT 1 FROM learner_requests r WHERE ${scopedExtraRequestSql()}
        AND json_extract(r.metadata,'$.mode') IS ? AND json_extract(r.metadata,'$.focus') IS ?)` : ''}`,
    bindings: [job.purpose, grant.subjectId, job.learner_id, Number(scope === 'language'),
      Number(scope.startsWith('goal_')), job.learner_id, grant.subjectRevision,
      ...(extra ? [grant.requestId, grant.requestMode ?? null, context.explorations[0].focus ?? null] : [])],
  };
}

export async function managedListeningGrant(db: EvidenceDb, job: Job, context: PlanContext, enabled?: string, requestMode?: unknown) {
  if (enabled !== 'true') return;
  const scope = listeningScope(job, context);
  if (!scope) return;
  const extra = scope.endsWith('extra');
  if (extra && requestMode != null && requestMode !== 'learn' && requestMode !== 'practice' && requestMode !== 'personal')
    return;
  const subject = context.subjects[0];
  const grant: Grant = { version: 1, jobId: job.id, subjectId: subject.subjectId, subjectRevision: subject.revision,
    requestId: extra ? job.ref_id : null, scope,
    ...(extra && { requestMode: requestMode === 'learn' || requestMode === 'practice' || requestMode === 'personal' ? requestMode : null }), };
  const guard = managedListeningGuard(job, context, enabled, grant);
  if (await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND (${guard.sql})`).bind(job.id, ...guard.bindings).first())
    return grant;
}

/** Upgrade only a validated authored package with all of its original audio, or keep its compatible grader. */
export function sealListeningPackage(lesson: LessonPackage, audio: ReadonlyMap<string, LessonAudio>, authoredAudioCount: number,
  context: PlanContext, subjectId: string, scope: Grant['scope']) {
  const grant = context.managedEngineListening;
  if (!grant || grant.scope !== scope || grant.subjectId !== subjectId || lesson.contract !== 'lesson-package/3' ||
      lesson.engineRevision || !audio.size || audio.size !== authoredAudioCount ||
      lesson.items.some(item => Boolean(item.audio) !== audio.has(item.id) ||
        (item.audio && item.input === 'short' && !item.key && lesson.gradingMode !== 'whole-lesson')) ||
      new TextEncoder().encode(issuedStimulus(lesson)).length > 32_000) return;
  const revised = {
    ...lesson, engineRevision: 2 as const, listeningRevision: 1 as const, gradingMode: 'whole-lesson' as const,
    items:lesson.items.map(item => item.audio ? { ...item, audio: { ...item.audio, ...audio.get(item.id)! } } : item),
  };
  if (new TextEncoder().encode(JSON.stringify(revised)).length <= maxLessonPackageBytes && lessonPackageV3.safeParse(revised).success)
    return revised;
}


export function managedListeningAssessmentGuard(job: Job, context: AssessContext) {
  if (context.listeningRevision !== 1) return unrestricted;
  return {
    sql: `ai_jobs.kind='assess' AND ai_jobs.purpose='submission' AND ${managedWrittenDisclosureSql}
      AND EXISTS(SELECT 1 FROM submissions sub JOIN learning_lessons l ON l.id=sub.lesson_id
        JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id
        WHERE sub.id=ai_jobs.ref_id AND sub.learner_id=ai_jobs.learner_id AND l.user_id=sub.learner_id
          AND l.id=? AND s.id=ai_jobs.subject_id AND s.sensitivity='normal' AND sub.engine_revision=2
          AND json_extract(l.payload,'$.listeningRevision')=1)`,
    bindings: [job.learner_id, context.lesson.lessonId],
  };
}

export async function assertManagedListeningCurrent(db: EvidenceDb, job: Job, context: PlanContext | AssessContext, enabled?: string) {
  const guard = 'subjects' in context ? managedListeningGuard(job,context,enabled) : managedListeningAssessmentGuard(job,context);
  if (guard.sql !== '1' && !await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND (${guard.sql})`).bind(job.id,...guard.bindings).first())
    throw new ApiError(409, 'Sổ hoặc quyền của lượt nghe vừa thay đổi.');
}
