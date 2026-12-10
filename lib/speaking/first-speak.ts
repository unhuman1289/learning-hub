import { addDays } from '../learner-model/rules.ts';
import { berlinDay, cutoffFor } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { sha256Hex } from '../hash.ts';
import { goalDailyEligibilitySql, goalWriterForOwnedDailyBook, type GoalWriterBindings } from '../ai-jobs/goal-policy.ts';
import { languageRequestSubjectSql } from '../ai-jobs/language-eligibility.ts';
import { serverSpeakingActivity } from './contracts.ts';
import { ownerPilot } from './owner.ts';
import { findPendingSpeakingCall, readySpeakingLocale, type SpeakingBindings } from './store.ts';

/**
 * Owner pilot only: one deterministic first Speak exercise for the exact configured book, so the planner's
 * choice is not the only way the pilot can ever see one. Default off. It is a first-party, AI-free writer with a
 * normal ai_jobs anchor (kind plan, purpose daily, trigger on_demand) because language_assignments requires one.
 *
 * It never displaces or changes another assignment:
 * - no seed while any daily job for the book and day is queued or leased (its lease snapshot stays valid);
 * - no seed on a day that has a single primary lesson or any Goal daily job (D1 triggers would refuse anyway);
 * - when the Goal writer owns today's slot, only while Goal is not eligible today, checked in the same write.
 *   Eligibility after the 00:00 cutoff cannot return later that day, so the slot was not going to be used.
 * - the legacy language planner keeps independent lanes; a saved Speak only marks its own lane as assigned.
 * Speak never blocks a later day's primary (goalPrimaryAvailableSql and lane checks exclude it).
 */
export type FirstSpeakBindings = SpeakingBindings & GoalWriterBindings & {
  SPEAKING_OWNER_FIRST_SPEAK?: string;
  ADAPTIVE_PILOT_SUBJECT_ID?: string;
};
export type FirstSpeakResult =
  | { status: 'off' | 'not_ready' | 'day_taken' | 'regular_pending' }
  | { status: 'saved' | 'exists'; jobId: string; assignmentId: string; learningDay: string };

const firstSpeakVersion = 'v1';

export async function firstSpeakIds(learner: string, subject: string) {
  const jobId = 'job_' + (await sha256Hex(`speaking-first:${firstSpeakVersion}:${learner}:${subject}`)).slice(0, 20);
  return { jobId, assignmentId: 'la_' + (await sha256Hex(jobId + ':speak')).slice(0, 20) };
}

async function existing(db: EvidenceDb, learner: string, subject: string) {
  return db.prepare(`SELECT a.id AS assignmentId,a.job_id AS jobId,a.learning_day AS learningDay FROM language_assignments a
    WHERE a.learner_id=? AND a.subject_id=? AND a.skill='speak' ORDER BY a.learning_day,a.id LIMIT 1`)
    .bind(learner, subject).first<{ assignmentId: string; jobId: string; learningDay: string }>();
}

export async function seedOwnerFirstSpeak(db: EvidenceDb, env: FirstSpeakBindings, now = new Date()): Promise<FirstSpeakResult> {
  const pilot = ownerPilot(env);
  // The flag names the book again, so a stale or copied value cannot open a different notebook.
  if (!pilot || env.SPEAKING_OWNER_FIRST_SPEAK !== pilot.subject) return { status: 'off' };
  const learner = pilot.profile, subject = pilot.subject;
  const saved = await existing(db, learner, subject);
  if (saved) return { status: 'exists', ...saved };
  // Same readiness as the planner's Speak lane: exact owner, adult, verified account, this book, target language.
  const locale = await readySpeakingLocale(db, env, learner, subject);
  if (!locale || await findPendingSpeakingCall(db, learner)) return { status: 'not_ready' };
  const day = berlinDay(now), stamp = now.toISOString();
  const { jobId, assignmentId } = await firstSpeakIds(learner, subject);
  const goalToday = await goalWriterForOwnedDailyBook(db, env, day, learner, subject);
  const scenario = JSON.stringify(serverSpeakingActivity(locale, Number.parseInt(assignmentId.at(-1)!, 16)));
  const lane = { skill: 'speak', status: 'saved', reason: null, assignmentId, readerLessonId: null,
    artifact: { scenario, itemIds: [], audioRefs: [] } };
  const outcome = JSON.stringify({ speakingFirst: firstSpeakVersion,
    languagePlan: { subjectId: subject, learningDay: day, lanes: [lane], reason: 'owner_first_speak' } });
  const snapshot = JSON.stringify({ speakingFirst: firstSpeakVersion,
    languagePlan: { protocol: 1, subjectId: subject, speakingLocale: locale,
      lanes: [{ skill: 'speak', reason: 'eligible', available: true, latestAssignmentId: null }] } });
  const token = 'first-speak:' + crypto.randomUUID();
  const gate = 'EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)';
  const goalGuard = goalToday ? `AND NOT (${goalDailyEligibilitySql('cfg.day', 'cfg.cutoff', 'cfg.pilot')})` : '';
  try {
    await db.batch([
      db.prepare(`INSERT OR IGNORE INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,ref_id,learning_day,priority,status,
          dedupe_key,created_at,updated_at,finished_at,expires_at,context_snapshot,outcome,apply_token,language_plan,assignment_protocol)
        SELECT ?,'plan','daily','on_demand',s.learner_id,s.id,NULL,cfg.day,40,'succeeded',?,?,?,?,?,?,?,?,0,0
        FROM subjects s JOIN user u ON u.id=s.learner_id CROSS JOIN (SELECT ? AS day,? AS cutoff,? AS pilot) cfg
        WHERE s.id=? AND s.learner_id=? AND s.status='active' AND ${languageRequestSubjectSql}
          AND NOT EXISTS(SELECT 1 FROM language_assignments a WHERE a.learner_id=s.learner_id AND a.subject_id=s.id AND a.skill='speak')
          AND NOT EXISTS(SELECT 1 FROM ai_jobs j WHERE j.learner_id=s.learner_id AND j.subject_id=s.id AND j.kind='plan'
            AND j.purpose='daily' AND j.learning_day=cfg.day AND (j.status IN ('queued','leased') OR j.assignment_protocol=1))
          AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.user_id=s.learner_id AND l.subject_id=s.id
            AND l.assigned_date=cfg.day AND l.slot='primary' AND l.package_version IN ('2','3') AND l.language_skill IS NULL)
          ${goalGuard}`)
        .bind(jobId, `plan:daily:${learner}:${subject}:speaking-first:${firstSpeakVersion}`, stamp, stamp, stamp,
          cutoffFor(addDays(day, 1)), snapshot, outcome, token, day, cutoffFor(day), env.ADAPTIVE_PILOT_SUBJECT_ID ?? '', subject, learner),
      db.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,reader_lesson_id,scenario,est_minutes,created_at)
        SELECT ?,?,?,?,'speak',?,NULL,?,5,? WHERE ${gate}`)
        .bind(assignmentId, learner, subject, day, jobId, scenario, stamp, jobId, token),
      db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,
          (SELECT count(*) FROM language_assignments WHERE job_id=?)=1
          AND EXISTS(SELECT 1 FROM language_assignments WHERE id=? AND job_id=? AND learner_id=? AND subject_id=? AND learning_day=?
            AND skill='speak' AND scenario=? AND completed_at IS NULL)
        WHERE ${gate}`)
        .bind(token + ':first-speak', jobId, assignmentId, jobId, learner, subject, day, scenario, jobId, token),
    ]);
  } catch (error) {
    // Uncertain write: read the saved state instead of retrying blindly.
    const after = await existing(db, learner, subject);
    if (after) return { status: after.jobId === jobId ? 'saved' : 'exists', ...after };
    throw error;
  }
  const after = await existing(db, learner, subject);
  if (after) return { status: after.jobId === jobId && after.learningDay === day ? 'saved' : 'exists', ...after };
  if (goalToday && !await db.prepare(`SELECT 1 FROM ai_jobs WHERE learner_id=? AND subject_id=? AND kind='plan'
      AND purpose='daily' AND learning_day=? LIMIT 1`).bind(learner, subject, day).first()) return { status: 'regular_pending' };
  return { status: 'day_taken' };
}
