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

/** Readers contribute directly from learning_lessons. Speak is the only ledger-only assignment. */
export async function readAssignmentSummaries(db: EvidenceDb, learner: string, day: string, subject?: string) {
  const weekOffset = (new Date(day+'T00:00:00Z').getUTCDay()+6)%7;
  const weekStart = addDays(day,-weekOffset);
  const {results=[]} = await db.prepare(`WITH scope AS (
    SELECT ? AS learner,? AS day,? AS week_start,? AS subject
  ), journey_scope AS (
    SELECT j.* FROM language_journeys j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
    JOIN scope ON j.learner_id=scope.learner AND j.learning_day<=scope.day AND (scope.subject IS NULL OR j.subject_id=scope.subject)
    WHERE s.status='active' AND (j.learning_day>=scope.week_start OR EXISTS(
      SELECT 1 FROM language_journey_steps st JOIN language_assignments a ON a.id=st.assignment_id
      JOIN learning_lessons l ON l.id=a.reader_lesson_id WHERE st.journey_id=j.id AND st.optional=0 AND l.completed_at IS NULL
    ))
  ), ${journeyStatesCtes}, allocations AS (
    SELECT l.subject_id,l.assigned_date,l.completed_at,CASE WHEN l.draft<>'{}' THEN l.id END AS draft_id,
      CASE
        WHEN l.completed_at IS NOT NULL THEN 'completed'
        WHEN EXISTS(SELECT 1 FROM submissions sub WHERE sub.id=(
          SELECT newest.id FROM submissions newest WHERE newest.lesson_id=l.id AND newest.learner_id=l.user_id
          ORDER BY newest.created_at DESC,newest.id DESC LIMIT 1
        ) AND sub.status IN ('grading','deferred')) THEN 'grading'
        WHEN ${openCorrectionSql} THEN 'correction'
        WHEN EXISTS(SELECT 1 FROM attempts a WHERE a.lesson_id=l.id AND a.learner_id=l.user_id AND a.status<>'void') THEN 'in_progress'
        ELSE 'not_started'
      END AS state
    FROM learning_lessons l JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id
    JOIN scope ON l.user_id=scope.learner AND l.assigned_date<=scope.day AND (scope.subject IS NULL OR l.subject_id=scope.subject)
    WHERE s.status='active' AND ${unlinkedReaderSql} AND l.package_version IN ('2','3') AND (l.completed_at IS NULL OR l.assigned_date>=scope.week_start)
    UNION ALL
    SELECT a.subject_id,a.learning_day,a.completed_at,NULL,CASE WHEN a.completed_at IS NULL THEN 'not_started' ELSE 'completed' END
    FROM language_assignments a JOIN subjects s ON s.id=a.subject_id AND s.learner_id=a.learner_id
    JOIN scope ON a.learner_id=scope.learner AND a.learning_day<=scope.day AND (scope.subject IS NULL OR a.subject_id=scope.subject)
    WHERE a.skill='speak' AND ${unlinkedSpeakingSql} AND s.status='active' AND (${notebookLanguageSql('s')}) IS NOT NULL
      AND (a.completed_at IS NOT NULL OR a.learning_day=scope.day OR json_extract(a.scenario,'$.assessmentVersion')=1)
      AND (a.completed_at IS NULL OR a.learning_day>=scope.week_start)
    UNION ALL
    SELECT j.subject_id,j.learning_day,summary.completed_at,NULL,summary.state
    FROM journey_scope j JOIN journey_states summary ON summary.journey_id=j.id
  )
  SELECT subject_id AS subjectId,count(*) FILTER(WHERE state='not_started') AS notStarted,
    count(*) FILTER(WHERE state='in_progress') AS inProgress,count(*) FILTER(WHERE state='grading') AS grading,
    count(*) FILTER(WHERE state='correction') AS correction,
    count(*) FILTER(WHERE state='completed') AS completed,
    count(*) FILTER(WHERE assigned_date>=week_start) AS weekAssigned,
    count(*) FILTER(WHERE assigned_date>=week_start AND completed_at IS NOT NULL) AS weekCompleted,
    json_group_array(draft_id) FILTER(WHERE state='not_started' AND draft_id IS NOT NULL) AS maybeDrafts
  FROM allocations CROSS JOIN scope GROUP BY subject_id`).bind(learner,day,weekStart,subject ?? null).all<AssignmentSummary & {maybeDrafts:string}>();
  return results;
}
