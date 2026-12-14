import type { EvidenceDb } from "../evidence/submit.ts";
import type { LanguageSkill } from "../contracts/language-plan.ts";

import { journeyStatesCtes,unlinkedReaderSql,unlinkedSpeakingSql } from './journey.ts';
import { submissionDatesColumns, type SubmissionDates } from "./submission-dates.ts";

export type NotebookLessonRow = SubmissionDates & {
  id: string; title: string; completedAt: string | null; assignedDate: string;
  kind: string; slot: string; reason: string; minutes: number | null; skill: string | null;
  languageSkill?: Exclude<LanguageSkill, "speak"> | null;
  hasWork: number; correct: number; graded: number; attempted: number; total: number;
  stepTitle?:string|null; stepRole?:"intro"|"practice"|"challenge"|"placement"|null;
  snoozedUntil?: string | null; solutionsSeen: number; correction: number; firstMonth: string;
};

const completedNotebookSql = `WITH journey_scope AS (
      SELECT * FROM language_journeys WHERE learner_id=?1 AND subject_id=?2
    ), ${journeyStatesCtes}, completed AS (
      SELECT id,user_id,json_extract(payload,'$.title') AS title,completed_at,'lesson' AS type,NULL AS feedback FROM learning_lessons l
      WHERE ${unlinkedReaderSql} AND user_id=?1 AND subject_id=?2 AND package_version IN ('2','3') AND completed_at IS NOT NULL
      UNION ALL
      SELECT a.id,a.learner_id,json_extract(a.scenario,'$.title'),a.completed_at,'speaking',
        (SELECT h.feedback FROM speaking_history h WHERE ?3=1 AND h.learner_id=a.learner_id
          AND h.subject_id=a.subject_id AND h.assignment_id=a.id AND h.completed_assignment=1
          ORDER BY h.finished_at DESC,h.id DESC LIMIT 1)
      FROM language_assignments a WHERE a.learner_id=?1 AND a.subject_id=?2 AND a.skill='speak' AND a.completed_at IS NOT NULL AND ${unlinkedSpeakingSql}
      UNION ALL
      SELECT j.id,j.learner_id,j.title,summary.core_completed_at,'journey',
        CASE WHEN summary.completed_at IS NULL THEN 'Đã xong phần chính' END
      FROM journey_scope j JOIN journey_states summary ON summary.journey_id=j.id WHERE summary.core_completed_at IS NOT NULL
      UNION ALL
      SELECT h.id,h.learner_id,h.title,h.finished_at,'speaking-feedback',h.feedback
      FROM speaking_history h WHERE ?3=1 AND h.learner_id=?1 AND h.subject_id=?2 AND h.completed_assignment=0
        AND NOT EXISTS(SELECT 1 FROM language_journey_steps st WHERE st.assignment_id=h.assignment_id)
    )`;

export async function readArchiveRevision(db: EvidenceDb, learner: string, subject: string, self: boolean) {
  const row = await db.prepare(`${completedNotebookSql} SELECT count(*) AS total,max(completed_at) AS latest FROM completed`)
    .bind(learner,subject,Number(self)).first<{total:number;latest:string|null}>();
  return `${row?.total ?? 0}:${row?.latest ?? ''}`;
}

export async function readCompletedNotebookLessons(db: EvidenceDb, learner: string, subject: string, offset: number, self = false) {
  const limit = 50;
  const { results = [] } = await db.prepare(`
    ${completedNotebookSql}, page AS (
      SELECT * FROM completed
      ORDER BY completed_at DESC,id DESC LIMIT ?4 OFFSET ?5
    )
    SELECT l.id,l.title,l.type,l.feedback,l.completed_at AS completedAt,
      ${submissionDatesColumns}
    FROM page l LEFT JOIN submissions s ON s.lesson_id=l.id AND s.learner_id=l.user_id
    GROUP BY l.id ORDER BY l.completed_at DESC,l.id DESC
  `).bind(learner, subject, Number(self), limit + 1, offset)
    .all<SubmissionDates & { id: string; title: string; type: "lesson" | "journey" | "speaking" | "speaking-feedback"; completedAt: string; feedback: string | null }>();
  return { lessons: results.slice(0, limit), nextOffset: results.length > limit ? offset + limit : null };
}

export async function readNotebookLessons(db: EvidenceDb, learner: string, subject: string, all: boolean, offset: number, openOnly = false) {
  const limit = all ? 400 : 50;
  const { results = [] } = await db.prepare(`
    WITH page AS (
      SELECT l.*, substr((SELECT min(history.assigned_date) FROM learning_lessons history
        WHERE history.user_id=l.user_id AND history.subject_id=l.subject_id
          AND history.package_version IN ('2','3')),1,7) firstMonth
      FROM learning_lessons l WHERE user_id=? AND subject_id=? AND ${unlinkedReaderSql} AND package_version IN ('2','3') AND (?=0 OR completed_at IS NULL)
      ORDER BY CASE WHEN ?=1 THEN assigned_date END DESC, completed_at IS NOT NULL,
        coalesce(completed_at,updated) DESC,id DESC
      LIMIT ? OFFSET ?
    ), submission_dates AS (
      SELECT s.lesson_id, ${submissionDatesColumns}
      FROM submissions s JOIN page l ON l.id=s.lesson_id AND l.user_id=s.learner_id
      GROUP BY s.lesson_id
    ), current_attempts AS (
      SELECT a.lesson_id,a.item_id,a.attempt_no,a.support,a.tutor_evidence,a.status,g.result,
        row_number() OVER (PARTITION BY a.lesson_id,a.item_id ORDER BY a.attempt_no DESC) position
      FROM attempts a JOIN page l ON l.id=a.lesson_id AND l.user_id=a.learner_id
      LEFT JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id
      WHERE a.status<>'void'
    ), counts AS (
      SELECT lesson_id,
        count(*) FILTER (WHERE position=1) attempted,
        count(*) FILTER (WHERE position=1 AND result IN ('partial','incorrect')) correction,
        count(*) FILTER (WHERE attempt_no=1 AND support='none' AND tutor_evidence='none' AND status='graded'
          AND result IN ('correct','partial','incorrect')) graded,
        count(*) FILTER (WHERE attempt_no=1 AND support='none' AND tutor_evidence='none' AND status='graded' AND result='correct') correct
      FROM current_attempts GROUP BY lesson_id
    )
    SELECT l.id,json_extract(l.payload,'$.title') title,l.assigned_date assignedDate,l.completed_at completedAt,
      l.kind,l.slot,l.reason,l.est_minutes minutes,l.snoozed_until snoozedUntil,l.firstMonth,l.step_role stepRole,l.language_skill languageSkill,
      sd.firstSubmittedAt,sd.lastResubmittedAt,
      (SELECT title FROM roadmap_steps r WHERE r.id=l.roadmap_step_id AND r.learner_id=l.user_id AND r.subject_id=l.subject_id) stepTitle,
      coalesce(c.attempted,0)>0 hasWork,coalesce(c.attempted,0) attempted,
      json_array_length(l.payload,'$.items') total,coalesce(c.correct,0) correct,coalesce(c.graded,0) graded,
      coalesce(c.correction,0) correction,
      (SELECT count(*) FROM json_each(l.support) WHERE value='solution') solutionsSeen,
      (SELECT name FROM skills WHERE id=json_extract(l.payload,'$.targetSkills[0]')
        AND learner_id=l.user_id AND subject_id=l.subject_id) skill
    FROM page l LEFT JOIN counts c ON c.lesson_id=l.id LEFT JOIN submission_dates sd ON sd.lesson_id=l.id
    ORDER BY CASE WHEN ?=1 THEN l.assigned_date END DESC, l.completed_at IS NOT NULL,
      coalesce(l.completed_at,l.updated) DESC,l.id DESC
  `).bind(learner, subject, Number(openOnly), Number(all), limit + 1, offset, Number(all)).all<NotebookLessonRow>();
  const hasMore = results.length > limit;
  let end = limit;
  if (all && hasMore) {
    const nextMonth = results[limit].assignedDate.slice(0, 7);
    const boundary = results.findIndex(row => row.assignedDate.startsWith(nextMonth));
    if (boundary > 0) end = boundary;
  }
  return { lessons: results.slice(0, end), nextOffset: hasMore ? offset + end : null };
}
