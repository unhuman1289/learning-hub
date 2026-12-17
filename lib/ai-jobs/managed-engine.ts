import { managedItemFormats } from '../subjects/item-kinds.ts';
import type { PlanContext } from '../contracts/ai-common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';

export const managedEngineAdultSql = `EXISTS(SELECT 1 FROM learner_settings ls JOIN user u ON u.id=ls.user_id
  WHERE ls.user_id=? AND ls.role='adult' AND u.status='active')`;

export function managedEngineSubject(context: PlanContext, subjectId: string) {
  if (!context.managedEngineSubjectIds?.includes(subjectId) && context.managedEngineSubjectId !== subjectId) return false;
  const subject = context.subjects.find(entry => entry.subjectId === subjectId);
  return !!subject && !!managedItemFormats(subject.limits.itemKinds, subject.framework?.key);
}

export function managedLanguageReader(context: PlanContext, subjectId: string, lane: string) {
  return context.languagePlan?.protocol === 1 && (lane === 'read' || lane === 'write') &&
    context.languagePlan?.recallTarget?.lane !== lane && managedEngineSubject(context, subjectId);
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
        AND ${managedEngineAdultSql}
        AND EXISTS(SELECT 1 FROM subjects WHERE id=? AND learner_id=? AND status='active' AND sensitivity='normal')
      WHERE ${gate}`).bind(token+':engine:'+lessonId,lessonId,learnerId,subjectId,learnerId,jobId,token),
  ];
}
