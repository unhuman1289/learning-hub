import { aiSubjectEnabled } from '../ai-controls.ts';
import { ApiError } from '../api-error.ts';
import { berlinDay, cutoffFor } from '../daily-policy.ts';
import { dailySubjectEligibleSql } from './daily-eligibility.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { enqueue, type QueueBindings } from './queue.ts';
import { goalDailyEligible, goalWriterForOwnedDailyBook } from './goal-policy.ts';
import { readGoalDailyPlan } from './goal-receipt.ts';
import { readLanguageDayPlan } from './language-receipt.ts';
import { readySpeakingLocale, type SpeakingBindings } from '../speaking/store.ts';

export const ordinaryDailyRequestSql = `s.legacy_track IS NULL AND s.system_kind IS NOT 'explore'
  AND s.learning_purpose IS NOT 'language'`;

export async function readDailyNotebookPlan(db: EvidenceDb, learner: string, subject: string, day: string) {
  const row = await db.prepare(`SELECT j.id,j.status,(
    SELECT json_group_array(l.id) FROM json_each(j.outcome,'$.subjects') target
    JOIN json_each(target.value,'$.lessonIds') saved
    JOIN learning_lessons l ON l.id=saved.value AND l.origin_job_id=j.id AND l.user_id=j.learner_id
      AND l.subject_id=j.subject_id AND l.assigned_date=j.learning_day AND l.slot='primary'
    WHERE json_extract(target.value,'$.subjectId')=j.subject_id
  ) AS lessons FROM ai_jobs j WHERE j.learner_id=? AND j.subject_id=? AND j.learning_day=?
    AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled' AND j.language_plan=0
    ORDER BY j.created_at DESC,j.id DESC LIMIT 1`)
    .bind(learner, subject, day).first<{ id: string; status: string; lessons: string }>();
  return row ? { id: row.id, status: row.status, learningDay: day, lessonIds: JSON.parse(row.lessons) as string[] } : null;
}

export function dailyNotebookRequestScope(db: EvidenceDb, learner: string, subject: string) {
  return db.prepare(`SELECT s.status FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.id=? AND s.learner_id=? AND u.status='active' AND ${ordinaryDailyRequestSql}`)
    .bind(subject, learner).first<{status: string}>();
}

export function dailyNotebookRequestEligible(db: EvidenceDb, learner: string, subject: string, day: string) {
  return db.prepare(`SELECT (${dailySubjectEligibleSql}) AS eligible
    FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.id=? AND s.learner_id=? AND ${ordinaryDailyRequestSql}`)
    .bind('',day,cutoffFor(day),subject,learner).first<{eligible:number}>();
}

export async function requestDailyNotebookPlan(db: EvidenceDb, env: QueueBindings, learner: string, subject: string, now = new Date()) {
  const owned = await dailyNotebookRequestScope(db, learner, subject);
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

export async function usesGoalDailyRequest(db: EvidenceDb, env: QueueBindings, learner: string, subject: string, day: string) {
  if (await goalWriterForOwnedDailyBook(db,env,day,learner,subject)) return true;
  return !!await db.prepare(`SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=? AND (s.opening_protocol=1
    OR EXISTS(SELECT 1 FROM ai_jobs j WHERE j.subject_id=s.id AND j.learner_id=s.learner_id AND j.assignment_protocol=1))`)
    .bind(subject,learner).first();
}

export async function readAssignmentDayPlan(db: EvidenceDb, env: SpeakingBindings, learner: string, subject: string, day: string, historicalLanguage: boolean) {
  const goal = await readGoalDailyPlan(db,learner,subject,day);
  if (goal) return goal;
  return historicalLanguage
    ? readLanguageDayPlan(db,learner,subject,day,await readySpeakingLocale(db,env,learner,subject))
    : readDailyNotebookPlan(db,learner,subject,day);
}

export async function requestGoalDailyPlan(db: EvidenceDb, env: QueueBindings & SpeakingBindings, learner: string, subject: string, now = new Date(), write=true) {
  const owned = await db.prepare(`SELECT s.status,s.learning_purpose FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.id=? AND s.learner_id=? AND u.status='active' AND s.system_kind IS NOT 'explore'`)
    .bind(subject,learner).first<{status:string;learning_purpose:string|null}>();
  if (!owned) throw new ApiError(404,'Không tìm thấy sổ.');
  const day = berlinDay(now);
  const read = () => readAssignmentDayPlan(db,env,learner,subject,day,owned.learning_purpose==='language');
  const existing = await read();
  if (existing || !write) return existing;
  if (owned.status!=='active') throw new ApiError(409,'Sổ chưa sẵn sàng để xin bài.');
  if (!await goalWriterForOwnedDailyBook(db,env,day,learner,subject) || !await aiSubjectEnabled(db,env,subject))
    throw new ApiError(503,'Tạm thời chưa mở soạn bài.');
  await enqueue(db,env,{kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject,scheduledDaily:null},now);
  const saved = await read();
  if (!saved) throw new ApiError(409,'Hãy học tiếp bài đang có. Sổ chưa đủ điều kiện nhận bài mới hôm nay.');
  return saved;
}

export async function goalRequestEligible(db:EvidenceDb, env:QueueBindings, learner:string, subject:string, day:string) {
  return await goalWriterForOwnedDailyBook(db,env,day,learner,subject)
    ? goalDailyEligible(db,learner,subject,day,env.ADAPTIVE_PILOT_SUBJECT_ID)
    : false;
}
