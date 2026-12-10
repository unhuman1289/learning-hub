import { cutoffFor } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { activeDailySubjectSql, wholeLessonSubmissionSql } from './daily-eligibility.ts';
import { journeyUnfinished } from './language-eligibility.ts';

export type GoalWriterBindings = {
  GOAL_ASSIGNMENT_WRITER?: string;
  GOAL_ASSIGNMENT_DAILY_FROM_DAY?: string;
};

/** An intentional all-notebook setting only for the existing Berlin daily slot. */
export function goalDailyRolloutActive(bindings: GoalWriterBindings, day: string) {
  const start = bindings.GOAL_ASSIGNMENT_DAILY_FROM_DAY;
  if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start) || day < start) return false;
  const parsed = new Date(start + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === start;
}


type GoalWriterBook = { learnerId: string; subjectId: string };
type GoalWriterScope = { learnerIds: string[] } | { books: GoalWriterBook[] };

const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 120;

function goalWriterScope(bindings: GoalWriterBindings, day: string): GoalWriterScope {
  const off = { learnerIds: [] };
  try {
    const config = JSON.parse(bindings.GOAL_ASSIGNMENT_WRITER ?? 'null');
    if (!config || typeof config.fromDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(config.fromDay) || day < config.fromDay) return off;
    if (Object.hasOwn(config, 'books')) {
      // A malformed book configuration must never become a broader cohort.
      if (Object.keys(config).sort().join(',') !== 'books,fromDay' || !Array.isArray(config.books) || config.books.length > 30 ||
          !config.books.every((pair: unknown) => pair && typeof pair === 'object' &&
            Object.keys(pair).sort().join(',') === 'learnerId,subjectId' &&
            'learnerId' in pair && validId(pair.learnerId) && 'subjectId' in pair && validId(pair.subjectId))) return off;
      const books = config.books as GoalWriterBook[];
      return new Set(books.map(pair => pair.subjectId)).size === books.length ? { books } : off;
    }
    if (!Array.isArray(config.learnerIds) || config.learnerIds.length > 30 || !config.learnerIds.every(validId)) return off;
    return { learnerIds: config.learnerIds };
  } catch { return off; }
}

/** Only an explicit legacy learner cohort opts in not-yet-created books and Explore. */
export function goalWriterCohort(bindings: GoalWriterBindings, day: string): string[] {
  const scope = goalWriterScope(bindings, day);
  return 'learnerIds' in scope ? scope.learnerIds : [];
}

export function goalWriterForBook(bindings: GoalWriterBindings, day: string, learnerId: string, subjectId: string): boolean {
  const scope = goalWriterScope(bindings, day);
  return 'books' in scope ? scope.books.some(pair => pair.learnerId === learnerId && pair.subjectId === subjectId)
    : scope.learnerIds.includes(learnerId);
}

/** Same scope as goalWriterForBook, on an owned subject (alias s) selected by D1. */
export function goalWriterBookPredicate(bindings: GoalWriterBindings, day: string) {
  const scope = goalWriterScope(bindings, day);
  if ('books' in scope && scope.books.length) return {
    sql: `EXISTS(SELECT 1 FROM json_each(?) pin
      WHERE json_extract(pin.value,'$.learnerId')=s.learner_id AND json_extract(pin.value,'$.subjectId')=s.id)`,
    bindings: [JSON.stringify(scope.books)],
  };
  if ('learnerIds' in scope && scope.learnerIds.length)
    return { sql: 's.learner_id IN (SELECT value FROM json_each(?))', bindings: [JSON.stringify(scope.learnerIds)] };
  return { sql: '0', bindings: [] };
}

/** Called only by the scheduler, which separately checks active profile/book and legacy opt-in. */
export function goalDailyWriterPredicate(bindings: GoalWriterBindings, day: string) {
  return goalDailyRolloutActive(bindings, day) ? {sql:'1',bindings:[]} : goalWriterBookPredicate(bindings, day);
}

/** Manual requests for the same daily slot follow its writer, not the extra-lesson writer. */
export async function goalWriterForOwnedDailyBook(db: EvidenceDb, bindings: GoalWriterBindings, day: string, learner: string, subject: string) {
  if (goalWriterForBook(bindings, day, learner, subject)) return true;
  return goalDailyRolloutActive(bindings, day) && !!await db.prepare(`SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
    WHERE s.learner_id=? AND s.id=? AND ${activeDailySubjectSql}`).bind(learner,subject).first();
}

// A reader from a v1 lane or v2 journey is checked with its generation's policy.
// Unlinked singles (including those left by a split) are still checked.
export function goalPrimaryAvailableSql(learner: string, subject: string, day: string, cutoff: string, useSubmission: string) {
  return `NOT EXISTS(SELECT 1 FROM learning_lessons l
    WHERE l.user_id=${learner} AND l.subject_id=${subject} AND l.slot='primary' AND l.language_skill IS NULL
      AND (l.assigned_date>=${day} OR CASE WHEN ${useSubmission} AND l.package_version IN ('2','3')
        AND (json_extract(l.payload,'$.gradingMode')='whole-lesson' OR (${wholeLessonSubmissionSql}) IS NOT NULL)
        THEN coalesce((${wholeLessonSubmissionSql}),'9999')>=${cutoff}
          OR (EXISTS(SELECT 1 FROM goal_assignments g WHERE g.lesson_id=l.id AND g.learner_id=l.user_id
            AND g.subject_id=l.subject_id AND g.job_id=l.origin_job_id)
            AND EXISTS(SELECT 1 FROM lesson_items i WHERE i.lesson_id=l.id AND i.origin='plan'
              AND NOT EXISTS(SELECT 1 FROM attempts a WHERE a.lesson_id=l.id AND a.learner_id=l.user_id AND a.item_id=i.item_id
                AND a.created_at<${cutoff} AND a.status<>'void')))
        ELSE coalesce(l.completed_at,'9999')>=${cutoff} END))
    AND NOT (${journeyUnfinished(learner,subject,day,cutoff)})
    AND NOT EXISTS(SELECT 1 FROM language_assignments a
      LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id
      WHERE a.learner_id=${learner} AND a.subject_id=${subject} AND
        (a.learning_day>=${day} OR (a.skill<>'speak' AND NOT EXISTS(SELECT 1 FROM language_journey_steps st WHERE st.assignment_id=a.id)
          AND a.id=(SELECT last.id FROM language_assignments last WHERE last.learner_id=a.learner_id
            AND last.subject_id=a.subject_id AND last.skill=a.skill ORDER BY last.learning_day DESC,last.id DESC LIMIT 1)
          AND coalesce(l.completed_at,'9999')>=${cutoff})))`;
}

export const goalUseSubmissionSql = (subject: string, pilot: string) => `(${subject}.legacy_track IS NULL OR ${subject}.id=${pilot})`;
export const goalDailyEligibilitySql = (day: string, cutoff: string, pilot: string) => `${activeDailySubjectSql} AND ${goalPrimaryAvailableSql('s.learner_id','s.id',day,cutoff,goalUseSubmissionSql('s',pilot))}`;

export const goalPreparedEvidenceSql = (lesson: string, learner: string, subject: string) => `SELECT json_array(l.updated,l.completed_at,
    sub.id,sub.status,sub.graded_at,json((SELECT json_group_array(json_array(i.item_id,
      json((SELECT json_array(a.id,a.current_grade_id,a.status) FROM attempts a WHERE a.learner_id=l.user_id
        AND a.lesson_id=l.id AND a.item_id=i.item_id ORDER BY a.attempt_no DESC LIMIT 1))))
      FROM (SELECT item_id FROM lesson_items WHERE lesson_id=l.id ORDER BY item_id LIMIT 25) i)))
  FROM learning_lessons l LEFT JOIN submissions sub ON sub.id=(SELECT recent.id FROM submissions recent
    WHERE recent.lesson_id=l.id AND recent.learner_id=l.user_id ORDER BY recent.created_at DESC,recent.id DESC LIMIT 1)
  WHERE l.id=${lesson} AND l.user_id=${learner} AND l.subject_id=${subject} AND l.slot='primary'`;

export async function goalDailyEligible(db: EvidenceDb, learner: string, subject: string, day: string, pilot = '') {
  return !!await db.prepare(`SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
    CROSS JOIN (SELECT ? AS day,? AS cutoff,? AS pilot) cfg WHERE s.learner_id=? AND s.id=?
    AND ${goalDailyEligibilitySql('cfg.day','cfg.cutoff','cfg.pilot')}`)
    .bind(day,cutoffFor(day),pilot,learner,subject).first();
}
