import { cutoffFor } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { activeDailySubjectSql, wholeLessonSubmissionSql } from './daily-eligibility.ts';
import { journeyUnfinished } from './language-eligibility.ts';

export type GoalWriterBindings = { GOAL_ASSIGNMENT_WRITER?: string };

/** The one creation switch holds a Berlin effective day and an explicit learner cohort. */
export function goalWriterCohort(bindings: GoalWriterBindings, day: string): string[] {
  try {
    const config = JSON.parse(bindings.GOAL_ASSIGNMENT_WRITER ?? 'null');
    if (!config || !/^\d{4}-\d{2}-\d{2}$/.test(config.fromDay) || day < config.fromDay ||
        !Array.isArray(config.learnerIds) || config.learnerIds.length > 30 ||
        !config.learnerIds.every((id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 120)) return [];
    return config.learnerIds;
  } catch { return []; }
}

// A reader from a v1 lane or v2 journey is checked with its generation's policy.
// Unlinked singles (including those left by a split) are still checked.
export function goalPrimaryAvailableSql(learner: string, subject: string, day: string, cutoff: string, useSubmission: string) {
  return `NOT EXISTS(SELECT 1 FROM learning_lessons l
    WHERE l.user_id=${learner} AND l.subject_id=${subject} AND l.slot='primary' AND l.language_skill IS NULL
      AND (l.assigned_date>=${day} OR CASE WHEN ${useSubmission} AND l.package_version IN ('2','3')
        AND json_extract(l.payload,'$.gradingMode')='whole-lesson'
        THEN coalesce((${wholeLessonSubmissionSql}),'9999')>=${cutoff}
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

export async function goalDailyEligible(db: EvidenceDb, learner: string, subject: string, day: string, pilot = '') {
  return !!await db.prepare(`SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
    CROSS JOIN (SELECT ? AS day,? AS cutoff,? AS pilot) cfg WHERE s.learner_id=? AND s.id=?
    AND ${goalDailyEligibilitySql('cfg.day','cfg.cutoff','cfg.pilot')}`)
    .bind(day,cutoffFor(day),pilot,learner,subject).first();
}
