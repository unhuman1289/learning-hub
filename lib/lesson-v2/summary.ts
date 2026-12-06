import { ApiError } from '../api-error.ts';
import { readTutorTurns } from '../tutor/service.ts';
import { submissionDatesColumns, type SubmissionDates } from './submission-dates.ts';
import { berlinDay } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { assessmentJoins, attemptAssessmentSql, type AssessmentState } from '../ai-jobs/assessment-status.ts';

export async function lessonSummary(db: EvidenceDb, learnerId: string, lessonId: string, now = new Date()) {
  const lesson = await db.prepare("SELECT subject_id FROM learning_lessons WHERE id=? AND user_id=? AND package_version IN ('2','3')")
    .bind(lessonId, learnerId).first<{ subject_id: string }>();
  if (!lesson) throw new ApiError(404, 'Không tìm thấy bài.');
  const [work, time, comments, skills, tutorTurns, submission] = await Promise.all([
    db.prepare(`WITH ranked AS (
      SELECT a.item_id,a.attempt_no,a.status,a.support,g.result,${attemptAssessmentSql('a')} AS assessment_state,
        row_number() OVER (PARTITION BY a.item_id ORDER BY a.attempt_no DESC) AS position
      FROM attempts a LEFT JOIN grades g ON g.id=a.current_grade_id
      JOIN submissions s ON s.id=a.submission_id ${assessmentJoins('s','a.subject_id')}
      WHERE a.lesson_id=? AND a.learner_id=?
    ) SELECT i.item_id,i.skill_ids,r.attempt_no,r.status,r.result,r.assessment_state,r.support,
      CASE json_extract(l.support,'$.'||i.item_id) WHEN 'solution' THEN 1 ELSE 0 END AS solution_seen,
      CASE json_extract(l.support,'$.'||i.item_id) WHEN 'hint1' THEN 1 WHEN 'hint2' THEN 2 ELSE 0 END AS hints,
      coalesce((SELECT max(CASE a.support WHEN 'hint1' THEN 1 WHEN 'hint2' THEN 2 ELSE 0 END)
        FROM attempts a WHERE a.lesson_id=i.lesson_id AND a.item_id=i.item_id AND a.learner_id=i.learner_id),0) AS past_hints
      FROM lesson_items i JOIN learning_lessons l ON l.id=i.lesson_id
      LEFT JOIN ranked r ON r.item_id=i.item_id AND r.position=1 WHERE i.lesson_id=? AND i.learner_id=? ORDER BY i.rowid`)
      .bind(lessonId, learnerId, lessonId, learnerId)
      .all<{ item_id: string; skill_ids: string; attempt_no: number | null; result: string | null; assessment_state: AssessmentState | null; support: string | null; solution_seen: number; hints: number; past_hints: number }>(),
    db.prepare('SELECT seconds FROM study_time WHERE user_id=? AND day=? AND track=?')
      .bind(learnerId, berlinDay(now), lesson.subject_id).first<{ seconds: number }>(),
    db.prepare(`SELECT json_extract(assess_job.outcome,'$.summary') AS summary FROM submissions s
      ${assessmentJoins('s','?3')}
      WHERE s.lesson_id=?1 AND s.learner_id=?2 AND assess_job.status='succeeded'
        AND json_type(assess_job.outcome,'$.summary')='text'
      ORDER BY s.created_at DESC,s.rowid DESC LIMIT 5`).bind(lessonId, learnerId, lesson.subject_id).all<{ summary: string }>(),
    db.prepare('SELECT id,name FROM skills WHERE subject_id=? AND learner_id=?').bind(lesson.subject_id, learnerId).all<{ id: string; name: string }>(),
    readTutorTurns(db, learnerId, lessonId),
    db.prepare(`SELECT ${submissionDatesColumns} FROM submissions WHERE lesson_id=? AND learner_id=?`)
      .bind(lessonId, learnerId).first<SubmissionDates>(),
  ]);
  const items = work.results ?? [];
  const names = new Map((skills.results ?? []).map((s) => [s.id,s.name]));
  const needsPractice = new Set<string>();
  for (const item of items) if (item.result === 'partial' || item.result === 'incorrect') {
    for (const id of JSON.parse(item.skill_ids) as string[]) {
      const name = names.get(id);
      if (name) needsPractice.add(name);
    }
  }
  const groups = {
    correctFirst: items.filter(i => i.result === "correct" && i.attempt_no === 1 && i.support !== "solution"),
    correctAfterRetry: items.filter(i => i.result === "correct" && (i.attempt_no ?? 0) > 1 && i.support !== "solution"),
    needsCorrection: items.filter(i => i.result === "incorrect" || i.result === "partial"),
    unanswered: items.filter(i => i.attempt_no === null && !i.solution_seen),
    solutionsSeen: items.filter(i => i.solution_seen || i.support === "solution"),
    pending: items.filter(i => i.assessment_state === 'grading' || i.assessment_state === 'handoff'),
    incomplete: items.filter(i => i.assessment_state === 'incomplete'),
  };
  return {
    total: items.length,
    correctFirst: groups.correctFirst.length,
    correctAfterRetry: groups.correctAfterRetry.length,
    needsCorrection: groups.needsCorrection.length,
    unanswered: groups.unanswered.length,
    solutionsSeen: groups.solutionsSeen.length,
    pending: groups.pending.length,
    incomplete: groups.incomplete.length,
    firstByResult: Object.fromEntries(Object.entries(groups).flatMap(([key, rows]) => rows[0] ? [[key, rows[0].item_id]] : [])),
    hintsUsed: items.reduce((n, i) => n + Math.max(i.hints,i.past_hints), 0),
    minutes: Math.floor((time?.seconds ?? 0) / 60),
    needsPractice: [...needsPractice],
    tutorTurns,
    submission,
    comments: [...new Set((comments.results ?? []).map((row) => row.summary).filter(Boolean))],
  };
}
export type LessonSummaryData = Awaited<ReturnType<typeof lessonSummary>>;
