import { containsContactDetails, containsPossibleClinicalIdentifier } from '../automation/privacy.ts';
import type { PlanContext } from '../contracts/ai-common.ts';
import type { GoalSpeakingChoice, GoalSpeakingOffer } from '../contracts/goal-assignment.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { sha256Hex } from '../hash.ts';
import { addDays } from '../learner-model/rules.ts';
import type { Job } from '../ai-jobs/context/common.ts';
import { discussionTopic, issueSpeakingScenario, plannedDiscussion, practiceTopic } from './contracts.ts';
import { profileGrantGuard, profileSpeakingConfig } from './profile-access.ts';
import { readySpeakingLocale, speakingAccess, type SpeakingBindings } from './store.ts';

/**
 * Optional Speak exercise beside a scheduled Goal lesson (docs/ops/SPEAKING-OWNER-PILOT.md).
 * An eligible notebook inherits the profile's Speaking grant. The offer also needs the notebook voice control on, no call in progress and no earlier Speak exercise still open.
 * The planner may pick role-play, a topical discussion or nothing; the server writes the scenario and roles.
 */
const historyDays = 28;
const speakMinutes = 5;

function scheduledGoalDaily(job: Job, subjectId: string) {
  return job.kind === 'plan' && job.purpose === 'daily' && job.trigger === 'scheduled' && job.assignment_protocol === 1 &&
    job.language_plan !== 1 && job.subject_id === subjectId;
}

async function goalSpeakingLocale(db: EvidenceDb, env: SpeakingBindings, job: Job, subjectId: string) {
  return readySpeakingLocale(db, env, job.learner_id, subjectId);
}

// Shared by the offer and the write, so the same conditions hold when the row is saved.
const speakAllowedSql = `coalesce((SELECT c.tts_enabled FROM ai_subject_controls c WHERE c.subject_id=s.id),1)=1
  AND s.status='active' AND s.learning_purpose='language' AND s.sensitivity='normal'
  AND NOT EXISTS(SELECT 1 FROM language_assignments open WHERE open.learner_id=s.learner_id AND open.subject_id=s.id
    AND open.skill='speak' AND open.completed_at IS NULL)
  AND NOT EXISTS(SELECT 1 FROM speaking_calls call WHERE call.learner_id=s.learner_id
    AND call.status IN ('open','uncertain') AND call.abandoned_at IS NULL)`;

export async function readGoalSpeakingOffer(db: EvidenceDb, env: SpeakingBindings, job: Job, subjectId: string): Promise<GoalSpeakingOffer | null> {
  if (!scheduledGoalDaily(job, subjectId)) return null;
  const locale = await goalSpeakingLocale(db, env, job, subjectId);
  if (!locale) return null;
  const facts = await db.prepare(`SELECT
      (SELECT count(*) FROM language_assignments a WHERE a.learner_id=s.learner_id AND a.subject_id=s.id AND a.skill='speak' AND a.learning_day>=?) AS offered,
      (SELECT count(*) FROM language_assignments a WHERE a.learner_id=s.learner_id AND a.subject_id=s.id AND a.skill='speak' AND a.learning_day>=? AND a.completed_at IS NOT NULL) AS completed,
      (SELECT max(a.learning_day) FROM language_assignments a WHERE a.learner_id=s.learner_id AND a.subject_id=s.id AND a.skill='speak') AS lastOffered,
      (SELECT coalesce(json_extract(a.scenario,'$.mode'),'roleplay') FROM language_assignments a WHERE a.learner_id=s.learner_id AND a.subject_id=s.id
        AND a.skill='speak' ORDER BY a.learning_day DESC,a.id DESC LIMIT 1) AS lastMode
    FROM subjects s WHERE s.id=? AND s.learner_id=? AND ${speakAllowedSql}`)
    .bind(addDays(job.learning_day, -historyDays), addDays(job.learning_day, -historyDays), subjectId, job.learner_id)
    .first<{ offered: number; completed: number; lastOffered: string | null; lastMode: string | null }>();
  if (!facts) return null;
  return {
    protocol: 1, locale, optional: true, modes: ['roleplay', 'discussion'], maxMinutes: speakMinutes,
    history: { offered: facts.offered, completed: facts.completed, lastOffered: facts.lastOffered,
      lastMode: facts.lastMode === 'discussion' ? 'discussion' : facts.lastMode ? 'roleplay' : null },
  };
}

export type GoalSpeakingPlan = { planned: 'roleplay' | 'discussion' | null; assignmentId: string | null };
type Issue = (path: string, code: string, message: string) => void;

/**
 * Validates the planner's choice against the snapshot offer and, if the call is still ready, returns one guarded
 * insert to run after the Goal lesson in the same batch. Readiness lost since the lease withdraws only the Speak
 * exercise: the written lesson is saved as usual and the outcome records the plan without a saved exercise.
 */
export async function goalSpeakingWrite(db: EvidenceDb, env: SpeakingBindings, job: Job, context: PlanContext,
  choice: GoalSpeakingChoice | null | undefined, lessonId: string, token: string, now: Date, issue: Issue) {
  const plan: GoalSpeakingPlan = { planned: choice?.mode ?? null, assignmentId: null };
  if (!choice) return { plan, statement: null };
  const offer = context.goalAssignment?.speaking;
  const subjectId = context.subjects[0]?.subjectId;
  if (!offer || !subjectId || !scheduledGoalDaily(job, subjectId)) {
    issue('/goalAssignment/speaking', 'goal_speaking', 'Lượt này không mở bài Nói.');
    return { plan, statement: null };
  }
  const words = choice.topic ? Object.values(choice.topic).join('\n') : '';
  if (words && (containsContactDetails(words) || containsPossibleClinicalIdentifier(words, 'clinical'))) {
    issue('/goalAssignment/speaking/topic', 'goal_speaking', 'Chủ đề nói có thể chứa định danh.');
    return { plan, statement: null };
  }
  if (await goalSpeakingLocale(db, env, job, subjectId) !== offer.locale) return { plan, statement: null };
  const access=await speakingAccess(db,env,job.learner_id);
  const config=profileSpeakingConfig(env);
  if (!access || !config || (access.subject && access.subject!==subjectId)) return { plan, statement:null };
  const consent=access.revision ? await profileGrantGuard(job.learner_id,config.project,access.revision) : {sql:'1',params:[]};
  const id = 'la_' + (await sha256Hex(job.id + ':speak')).slice(0, 20);
  const pick = Number.parseInt(id.at(-1)!, 16) % 2;
  const task = choice.mode === 'roleplay'
    ? practiceTopic(offer.locale, pick ? 'community' : 'library')
    : choice.topic ? plannedDiscussion(offer.locale, choice.topic) : discussionTopic(offer.locale, pick ? 'study' : 'weekend');
  const scenario=issueSpeakingScenario(task,env.SPEAKING_RUBRIC_V2_ENABLED);
  plan.assignmentId = id;
  const statement = db.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,reader_lesson_id,scenario,est_minutes,created_at)
    SELECT ?,s.learner_id,s.id,?,'speak',?,NULL,?,?,? FROM subjects s
    WHERE s.id=? AND s.learner_id=? AND ${speakAllowedSql} AND ${consent.sql}
      AND EXISTS(SELECT 1 FROM learning_lessons l WHERE l.id=? AND l.origin_job_id=? AND l.user_id=s.learner_id
        AND l.subject_id=s.id AND l.assigned_date=? AND l.slot='primary')
      AND EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`)
    .bind(id, job.learning_day, job.id, JSON.stringify(scenario), speakMinutes, now.toISOString(),
      subjectId, job.learner_id, ...consent.params, lessonId, job.id, job.learning_day, job.id, token);
  return { plan, statement };
}
