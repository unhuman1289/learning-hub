import { aiSubjectEnabled } from '../ai-controls.ts';
import { ApiError } from '../api-error.ts';
import { berlinDay } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { enqueue, type QueueBindings } from './queue.ts';

export function readDailyNotebookPlan(db: EvidenceDb, learner: string, subject: string, day: string) {
  return db.prepare(`SELECT id,status FROM ai_jobs WHERE learner_id=? AND subject_id=? AND learning_day=?
    AND kind='plan' AND purpose='daily' AND trigger='scheduled' ORDER BY created_at DESC,id DESC LIMIT 1`)
    .bind(learner, subject, day).first<{ id: string; status: string }>();
}

export async function requestDailyNotebookPlan(db: EvidenceDb, env: QueueBindings, learner: string, subject: string, now = new Date()) {
  const owned = await db.prepare(`SELECT s.status FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.id=? AND s.learner_id=? AND u.status='active' AND s.system_kind IS NOT 'explore'
      AND s.learning_purpose IS NOT 'language'`).bind(subject, learner).first<{ status: string }>();
  if (!owned) throw new ApiError(404, 'Không tìm thấy sổ.');
  if (owned.status !== 'active') throw new ApiError(409, 'Sổ chưa sẵn sàng để xin bài.');
  const day = berlinDay(now);
  const existing = await readDailyNotebookPlan(db, learner, subject, day);
  if (existing) return existing;
  if (!await aiSubjectEnabled(db, env, subject)) throw new ApiError(503, 'Tạm thời chưa mở soạn bài.');
  // Use the scheduler's transactional eligibility and duplicate guard.
  await enqueue(db, env, { learnerId: learner, subjectId: subject, kind: 'plan', purpose: 'daily',
    dailyRunId: now.toISOString(), scheduledDaily: null }, now);
  const plan = await readDailyNotebookPlan(db, learner, subject, day);
  if (!plan) throw new ApiError(409, 'Hãy học tiếp bài đang có. Sổ chưa đủ điều kiện nhận bài mới hôm nay.');
  return plan;
}
