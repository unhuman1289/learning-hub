import { aiSubjectEnabled } from '../ai-controls.ts';
import { ApiError } from '../api-error.ts';
import { berlinDay, cutoffFor, nextBerlinCutoff } from '../daily-policy.ts';
import { dailyGeneralSubjectEligibleSql, dailySubjectEligibleSql } from './daily-eligibility.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { enqueue, type QueueBindings } from './queue.ts';
import { goalDailyEligible, goalWriterForOwnedDailyBook } from './goal-policy.ts';
import { readGoalDailyPlan } from './goal-receipt.ts';
import { readLanguageDayPlan } from './language-receipt.ts';
import { readySpeakingLocale, type SpeakingBindings } from '../speaking/store.ts';
import { openAiPlanTimeout, ordinaryTimeoutRecoverableSql, timeoutReplacementSql } from './daily-timeout.ts';
import { goalTimeoutAdmission } from './goal-timeout.ts';

export const ordinaryDailyRequestSql = `s.legacy_track IS NULL AND s.system_kind IS NOT 'explore'
  AND s.learning_purpose IS NOT 'language'`;

export async function readDailyNotebookPlan(db: EvidenceDb, learner: string, subject: string, day: string) {
  const row = await db.prepare(`SELECT j.id,j.status,j.error,
    CASE WHEN ${timeoutReplacementSql('j')} THEN j.ref_id
      WHEN j.dedupe_key LIKE '%:r1' THEN (SELECT original.id FROM ai_jobs original
        WHERE original.dedupe_key=substr(j.dedupe_key,1,length(j.dedupe_key)-3)
          AND original.learner_id=j.learner_id AND original.subject_id=j.subject_id AND original.learning_day=j.learning_day)
      END AS replaces, (
    SELECT json_group_array(l.id) FROM json_each(j.outcome,'$.subjects') target
    JOIN json_each(target.value,'$.lessonIds') saved
    JOIN learning_lessons l ON l.id=saved.value AND l.origin_job_id=j.id AND l.user_id=j.learner_id
      AND l.subject_id=j.subject_id AND l.assigned_date=j.learning_day AND l.slot='primary'
    WHERE json_extract(target.value,'$.subjectId')=j.subject_id
  ) AS lessons FROM ai_jobs j WHERE j.learner_id=? AND j.subject_id=? AND j.learning_day=?
    AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled' AND j.language_plan=0
    ORDER BY (j.dedupe_key LIKE '%:r1') DESC,j.created_at DESC,j.id DESC LIMIT 1`)
    .bind(learner,subject,day).first<{id:string;status:string;error:string|null;lessons:string;replaces:string|null}>();
  if (!row) return null;
  const retryable = row.status==='failed' && row.error===openAiPlanTimeout && !row.replaces &&
    !!await db.prepare(`SELECT 1 FROM ai_jobs j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
      JOIN user u ON u.id=s.learner_id
      WHERE j.id=? AND j.learner_id=? AND j.subject_id=? AND j.learning_day=?
      AND ${ordinaryTimeoutRecoverableSql} AND ${dailyGeneralSubjectEligibleSql}
      AND strftime('%Y-%m-%dT%H:%M:%fZ','now')>=? AND strftime('%Y-%m-%dT%H:%M:%fZ','now')<j.expires_at
      AND strftime('%Y-%m-%dT%H:%M:%fZ','now')<?`)
      .bind(row.id,learner,subject,day,'',day,cutoffFor(day),cutoffFor(day),nextBerlinCutoff(day)).first();
  return {
    id: row.id, status: row.status, learningDay: day, lessonIds: JSON.parse(row.lessons) as string[],
    ...(retryable ? {retryableTimeout:true} : {}),
    ...(row.replaces ? {replaces:row.replaces} : {}),
  };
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

export type DailyTimeoutRetry = { id: string; day: string };

export async function requestDailyNotebookPlan(db: EvidenceDb, env: QueueBindings, learner: string, subject: string, now = new Date(),
  retry?: DailyTimeoutRetry) {
  const owned = await dailyNotebookRequestScope(db, learner, subject);
  if (!owned) throw new ApiError(404, 'Không tìm thấy sổ.');
  if (owned.status !== 'active') throw new ApiError(409, 'Sổ chưa sẵn sàng để xin bài.');
  const day = berlinDay(now);
  const existing = await readDailyNotebookPlan(db, learner, subject, day);
  if (!retry && existing) return existing;
  if (retry) {
    if (retry.day !== day || !existing) throw new ApiError(409, 'Yêu cầu thử lại đã đổi. Hãy mở lại sổ.');
    if (existing.replaces === retry.id) return existing;
    if (existing.id !== retry.id || !existing.retryableTimeout)
      throw new ApiError(409, 'Bài hôm nay chưa thể soạn lại. Hãy mở lại sổ.');
    if (!await aiSubjectEnabled(db, env, subject)) throw new ApiError(503, 'Tạm thời chưa mở soạn bài.');
    const parent = await db.prepare('SELECT dedupe_key FROM ai_jobs WHERE id=?')
      .bind(existing.id).first<{dedupe_key:string}>();
    if (parent) await enqueue(db,env,{kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject,
      scheduledDaily:{id:existing.id,dedupeKey:parent.dedupe_key,timeout:true}},now);
    const current = await readDailyNotebookPlan(db,learner,subject,day);
    if (current?.replaces !== retry.id) throw new ApiError(409, 'Bài hôm nay chưa thể soạn lại. Hãy mở lại sổ.');
    return current;
  }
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

export async function readAssignmentDayPlan(db: EvidenceDb, env: SpeakingBindings & QueueBindings, learner: string,
  subject: string, day: string, historicalLanguage: boolean, owner = false) {
  const goal = await readGoalDailyPlan(db,learner,subject,day,owner ? env : undefined);
  if (goal) return goal;
  return historicalLanguage
    ? readLanguageDayPlan(db,learner,subject,day,await readySpeakingLocale(db,env,learner,subject))
    : readDailyNotebookPlan(db,learner,subject,day);
}

export async function requestGoalDailyPlan(db: EvidenceDb, env: QueueBindings & SpeakingBindings, learner: string, subject: string,
  now = new Date(), write=true, retry?: DailyTimeoutRetry) {
  const owned = await db.prepare(`SELECT s.status,s.learning_purpose FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.id=? AND s.learner_id=? AND u.status='active' AND s.system_kind IS NOT 'explore'`)
    .bind(subject,learner).first<{status:string;learning_purpose:string|null}>();
  if (!owned) throw new ApiError(404,'Không tìm thấy sổ.');
  const day = berlinDay(now);
  if (retry && retry.day!==day) throw new ApiError(409,'Yêu cầu thử lại đã đổi. Hãy mở lại sổ.');
  if (retry && write) {
    const readGoal = () => readGoalDailyPlan(db,learner,subject,day);
    const existing = await readGoal();
    if (existing?.replaces===retry.id) return existing;
    if (existing?.id!==retry.id) throw new ApiError(409,'Bài hôm nay chưa thể soạn lại. Hãy mở lại sổ.');
    const admission = goalTimeoutAdmission(env,day,learner,subject,retry.id);
    const parent = await db.prepare(admission.sql).bind(...admission.bindings).first<{id:string;dedupe_key:string}>();
    if (parent) await enqueue(db,env,{kind:'plan',purpose:'daily',learnerId:learner,subjectId:subject,
      scheduledDaily:{id:parent.id,dedupeKey:parent.dedupe_key,goalTimeout:true}},now);
    const current = await readGoal();
    if (current?.replaces!==retry.id) throw new ApiError(409,'Bài hôm nay chưa thể soạn lại. Hãy mở lại sổ.');
    return current;
  }
  const read = () => readAssignmentDayPlan(db,env,learner,subject,day,owned.learning_purpose==='language',true);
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
