import { berlinDay } from '../daily-policy.ts';
import { usesAdaptivePlan } from '../subjects/sql.ts';
import type { EvidenceDb } from '../evidence/submit';
import { readNotebookLessons } from './notebook-list.ts';
import { readGoalDailyPlan } from '../ai-jobs/goal-receipt.ts';
import { readDailyNotebookPlan } from '../ai-jobs/request-daily-plan.ts';

export async function readNotebookBook(
  db: EvidenceDb, learner: string, id: string,
  subject: { status: string; legacy_track: string | null; setup_protocol?: number; opening_protocol?: number },
  view: 'status' | 'history' | 'open' | 'default', offset: number, pilot?: string,
) {
  const statusOnly = view === 'status';
  const adaptive = usesAdaptivePlan(id, subject.legacy_track, pilot);
  const day = berlinDay();
  const [initial, nightly, rows, held] = await Promise.all([
    subject.status === 'setup' && offset === 0
      ? db.prepare("SELECT status FROM ai_jobs WHERE learner_id=? AND subject_id=? AND purpose='initial' AND assignment_protocol=? ORDER BY created_at DESC LIMIT 1")
        .bind(learner, id, subject.opening_protocol ?? 0).first<{ status: string }>()
      : null,
    subject.status === 'active' ? readGoalDailyPlan(db,learner,id,day).then(plan=>
      plan ? {...plan,status:plan.status==='prepared' ? 'leased' : plan.status} : readDailyNotebookPlan(db,learner,id,day)) : null,
    statusOnly ? null : readNotebookLessons(db, learner, id, view === 'history', offset, view === 'open'),
    offset===0 && (subject.status==='setup' || subject.status==='active') ? db.prepare(`SELECT CASE
        WHEN json_extract(j.outcome,'$.reason')='notebook_source_hold' THEN j.error END AS message
      FROM ai_jobs j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
      WHERE j.learner_id=? AND j.subject_id=? AND s.source_scope='notebook' AND j.kind='plan'
        AND ((s.status='setup' AND j.purpose='initial') OR
          (s.status='active' AND j.purpose='daily' AND j.learning_day=?))
      ORDER BY j.created_at DESC,j.id DESC LIMIT 1`).bind(learner,id,day).first<{message:string|null}>() : null,
  ]);
  const setup = subject.status === 'setup';
  // The caller can hold the pre-commit subject while the job query sees the saved result.
  const setupState = setup && (subject.setup_protocol === 2 || subject.opening_protocol === 1) && offset === 0
    ? initial && !['queued','leased','succeeded'].includes(initial.status) ? 'error' as const : 'pending' as const
    : null;
  return { ...rows, adaptive, day, nightly, initial, setup, setupState, sourceHold:held?.message ?? null };
}
