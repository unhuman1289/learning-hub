import { notebookLanguageSql } from '../subjects/intent.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { journeyStatesCtes,unlinkedReaderSql,unlinkedSpeakingSql } from './journey.ts';
import { addDays } from '../learner-model/rules.ts';

export const openCorrectionSql = `EXISTS(SELECT 1 FROM attempts a JOIN grades g ON g.id=a.current_grade_id
  WHERE a.lesson_id=l.id AND a.learner_id=l.user_id AND a.status='graded' AND g.result IN ('incorrect','partial')
    AND NOT EXISTS(SELECT 1 FROM attempts newer WHERE newer.lesson_id=l.id AND newer.item_id=a.item_id AND newer.attempt_no>a.attempt_no))`;

export type AssignmentSummary = {
  subjectId:string; notStarted:number; inProgress:number; grading:number; correction:number; completed:number;
  weekAssigned:number; weekCompleted:number;
};

export function assignmentWeekStart(day: string) {
  const weekOffset = (new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7;
  return addDays(day, -weekOffset);
}

/** Readers contribute directly from learning_lessons. Weekly grading counts include completed readers awaiting grades. */
export async function readAssignmentSummaries(db: EvidenceDb, learner: string, day: string, subject?: string, weekOnly = false) {
  const weekStart = assignmentWeekStart(day);
  const subjectScope = weekOnly ? "s.status<>'archived'" : "s.status='active'";
  const {results=[]} = await db.prepare(`WITH scope AS (
    SELECT ? AS learner,? AS day,? AS week_start,? AS subject
  ), journey_scope AS (
    SELECT j.* FROM scope
    CROSS JOIN subjects s ON s.learner_id=scope.learner
    CROSS JOIN language_journeys j ON j.learner_id=s.learner_id AND j.subject_id=s.id
    WHERE ${subjectScope} AND (scope.subject IS NULL OR s.id=scope.subject) AND j.learning_day<=scope.day
    AND (j.learning_day>=scope.week_start ${weekOnly ? '' : `OR EXISTS(
      SELECT 1 FROM language_journey_steps st JOIN language_assignments a ON a.id=st.assignment_id
      JOIN learning_lessons l ON l.id=a.reader_lesson_id WHERE st.journey_id=j.id AND st.optional=0 AND l.completed_at IS NULL
    )`})
  ), ${journeyStatesCtes}, readers AS (
    SELECT l.*, (sub.status IN ('grading','deferred')) AS waiting
    FROM learning_lessons l JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id
    JOIN scope ON l.user_id=scope.learner AND l.assigned_date<=scope.day AND (scope.subject IS NULL OR l.subject_id=scope.subject)
    LEFT JOIN submissions sub ON sub.id=(
      SELECT newest.id FROM submissions newest WHERE newest.lesson_id=l.id AND newest.learner_id=l.user_id
      ORDER BY newest.created_at DESC,newest.id DESC LIMIT 1
    )
    WHERE ${subjectScope} AND ${unlinkedReaderSql} AND l.package_version IN ('2','3')
      AND (${weekOnly ? '' : 'l.completed_at IS NULL OR '}l.assigned_date>=scope.week_start)
  ), allocations AS (
    SELECT l.subject_id,l.assigned_date,l.completed_at,CASE WHEN l.draft<>'{}' THEN l.id END AS draft_id,l.waiting,
      CASE
        WHEN l.completed_at IS NOT NULL THEN 'completed'
        WHEN l.waiting THEN 'grading'
        WHEN ${openCorrectionSql} THEN 'correction'
        WHEN EXISTS(SELECT 1 FROM attempts a WHERE a.lesson_id=l.id AND a.learner_id=l.user_id AND a.status<>'void') THEN 'in_progress'
        ELSE 'not_started'
      END AS state
    FROM readers l
    UNION ALL
    SELECT a.subject_id,a.learning_day,a.completed_at,NULL,0,CASE WHEN a.completed_at IS NULL THEN 'not_started' ELSE 'completed' END
    FROM scope
    CROSS JOIN subjects s ON s.learner_id=scope.learner
    CROSS JOIN language_assignments a ON a.learner_id=s.learner_id AND a.subject_id=s.id
    WHERE a.skill='speak' AND ${unlinkedSpeakingSql} AND ${subjectScope} AND (${notebookLanguageSql('s')}) IS NOT NULL
      AND (scope.subject IS NULL OR s.id=scope.subject) AND a.learning_day<=scope.day
      AND (a.completed_at IS NOT NULL OR a.learning_day=scope.day OR json_extract(a.scenario,'$.assessmentVersion')=1)
      AND (${weekOnly ? '' : 'a.completed_at IS NULL OR '}a.learning_day>=scope.week_start)
    UNION ALL
    SELECT j.subject_id,j.learning_day,summary.completed_at,NULL,summary.state='grading',summary.state
    FROM journey_scope j JOIN journey_states summary ON summary.journey_id=j.id
  )
  SELECT subject_id AS subjectId,count(*) FILTER(WHERE state='not_started') AS notStarted,
    count(*) FILTER(WHERE state='in_progress') AS inProgress,count(*) FILTER(WHERE ${weekOnly ? 'waiting' : "state='grading'"}) AS grading,
    count(*) FILTER(WHERE state='correction') AS correction,
    count(*) FILTER(WHERE state='completed') AS completed,
    count(*) FILTER(WHERE assigned_date>=week_start) AS weekAssigned,
    count(*) FILTER(WHERE assigned_date>=week_start AND completed_at IS NOT NULL) AS weekCompleted,
    json_group_array(draft_id) FILTER(WHERE state='not_started' AND draft_id IS NOT NULL) AS maybeDrafts
  FROM allocations CROSS JOIN scope GROUP BY subject_id`).bind(learner,day,weekStart,subject ?? null).all<AssignmentSummary & {maybeDrafts:string}>();
  return results;
}
