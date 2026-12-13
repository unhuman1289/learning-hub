import { berlinDay } from './daily-policy.ts';
import type { EvidenceDb } from './evidence/submit.ts';
import { addDays, normalizeErrorLabel } from './learner-model/rules.ts';
import { assignmentWeekStart, readAssignmentSummaries } from './lesson-v2/assignment-summary.ts';
import { readDaySql, toStudyDay } from './study-sql.ts';

type ReviewIssue = { id: string; label: string; notebook: string; skill: string; count: number };
type Review = { issues: ReviewIssue[]; waiting: boolean; evidence: 'empty' | 'waiting' | 'insufficient' | 'ready' | 'limited' };
const MAX_RECENT_ATTEMPTS = 500;
const MIN_STUDY_SECONDS = 120;
const MAX_STREAK_DAYS = 365;

async function recentReview(db: EvidenceDb, learner: string, day: string): Promise<Review> {
  const { results = [] } = await db.prepare(`WITH recent AS MATERIALIZED (
    SELECT a.id, a.day, a.subject_id, a.skill_ids, a.status, g.result, g.grader, g.errors,
      (sub.status IN ('grading','deferred')) AS waiting
    FROM subjects s
    CROSS JOIN attempts a ON a.learner_id=s.learner_id AND a.subject_id=s.id
    JOIN lesson_items i ON i.lesson_id=a.lesson_id AND i.item_id=a.item_id AND i.learner_id=a.learner_id AND i.subject_id=a.subject_id
    JOIN submissions sub ON sub.id=a.submission_id AND sub.learner_id=a.learner_id AND sub.lesson_id=a.lesson_id
    LEFT JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id AND g.superseded_by IS NULL
    WHERE s.learner_id=? AND s.status<>'archived' AND a.day BETWEEN ? AND ?
      AND a.attempt_no=1 AND i.flag IS NOT 'item_void'
      AND (a.status='graded' OR (a.status='pending' AND sub.status IN ('grading','deferred')))
    LIMIT ?
  ), labels AS (
    SELECT r.id, tag.value FROM recent r JOIN json_each(r.errors) tag ON tag.type='object'
    WHERE r.status='graded' AND r.result IN ('incorrect','partial')
    UNION ALL
    SELECT r.id, tag.value FROM recent r JOIN json_each((
      SELECT d.errors FROM attempt_diagnoses d WHERE d.attempt_id=r.id AND d.learner_id=?
      ORDER BY d.created_at DESC,d.id DESC LIMIT 1
    )) tag ON tag.type='object'
    WHERE r.status='graded' AND r.result IN ('incorrect','partial') AND r.grader='auto'
  )
  SELECT r.day,r.subject_id,r.skill_ids,r.waiting,
    json_group_array(json_object('label',json_extract(tag.value,'$.label'),'skillId',json_extract(tag.value,'$.skillId'))) FILTER (
      WHERE json_type(tag.value,'$.label')='text' AND coalesce(json_extract(tag.value,'$.unverified'),0)=0
    ) AS labels
  FROM recent r LEFT JOIN labels tag ON tag.id=r.id
  GROUP BY r.id ORDER BY r.day,r.id`)
    .bind(learner, addDays(day, -6), day, MAX_RECENT_ATTEMPTS + 1, learner)
    .all<{ day: string; subject_id: string; skill_ids: string; waiting: number; labels: string }>();

  if (results.length > MAX_RECENT_ATTEMPTS) return { issues: [], waiting: false, evidence: 'limited' };
  const waiting = results.some(row => row.waiting);
  const groups = new Map<string, { subject: string; skillId: string; norm: string; count: number; days: Set<string> }>();
  for (const row of results) {
    const skills = JSON.parse(row.skill_ids) as string[];
    const seen = new Set<string>();
    for (const { label, skillId } of JSON.parse(row.labels) as { label: string; skillId: string | null }[]) {
      const norm = normalizeErrorLabel(label);
      if (!norm) continue;
      for (const id of skills) {
        if (skillId && skillId !== id) continue;
        const key = JSON.stringify([row.subject_id, id, norm]);
        if (seen.has(key)) continue;
        seen.add(key);
        const issue = groups.get(key) ?? { subject: row.subject_id, skillId: id, norm, count: 0, days: new Set<string>() };
        issue.count++;
        issue.days.add(row.day);
        groups.set(key, issue);
      }
    }
  }
  const candidates = [...groups.values()].filter(issue => issue.days.size >= 2);
  const issues = candidates.length ? (await db.prepare(`SELECT e.id,e.label,s.title AS notebook,k.name AS skill,
      json_extract(candidate.value,'$.count') AS count
    FROM json_each(?) candidate
    JOIN error_patterns e ON e.skill_id=json_extract(candidate.value,'$.skillId')
      AND e.label_norm=json_extract(candidate.value,'$.norm') AND e.subject_id=json_extract(candidate.value,'$.subject')
    JOIN skills k ON k.id=e.skill_id AND k.learner_id=e.learner_id AND k.subject_id=e.subject_id
    JOIN subjects s ON s.id=e.subject_id AND s.learner_id=e.learner_id
    WHERE e.learner_id=? AND e.confidence='confirmed' AND e.status IN ('open','improving')
      AND e.occurrences>0 AND k.status<>'retired' AND s.status<>'archived'
    ORDER BY count DESC,s.title,e.label,k.name,e.id LIMIT 3`)
    .bind(JSON.stringify(candidates), learner).all<ReviewIssue>()).results ?? [] : [];
  const evidence = issues.length ? 'ready' : waiting ? 'waiting' : results.length ? 'insufficient' : 'empty';
  return { issues, waiting, evidence };
}

export async function readDeskProgress(db: EvidenceDb, learner: string, viewer: string, now: Date) {
  const day = berlinDay(now);
  const weekStart = assignmentWeekStart(day);
  const [settings, { results: studyRows = [] }, rhythm, assignments, review] = await Promise.all([
    db.prepare(`SELECT daily_target_minutes,coalesce(tutor_enabled,1) AS tutor_enabled
      FROM "user" u LEFT JOIN learner_settings st ON st.user_id=u.id WHERE u.id=?`)
      .bind(learner).first<{ daily_target_minutes: number | null; tutor_enabled: number }>(),
    db.prepare(readDaySql).bind(learner, day).all<{ track: string; seconds: number }>(),
    db.prepare(`SELECT day FROM study_time WHERE user_id=? AND day BETWEEN ? AND ?
      GROUP BY day HAVING sum(seconds)>=?`)
      .bind(learner, addDays(day, -MAX_STREAK_DAYS), day, MIN_STUDY_SECONDS).all<{ day: string }>()
      .catch(() => null),
    readAssignmentSummaries(db, learner, day, undefined, true).catch(() => null),
    viewer === learner ? recentReview(db, learner, day).catch(() => null) : null,
  ]);
  const studied = new Set(rhythm?.results?.map(row => row.day));
  const start = studied.has(day) ? day : addDays(day, -1);
  let streak = 0;
  while (streak < MAX_STREAK_DAYS && studied.has(addDays(start, -streak))) streak++;
  return {
    study: toStudyDay(day, studyRows, settings?.daily_target_minutes),
    tutor: { enabled: viewer === learner && settings?.tutor_enabled === 1 },
    desk: {
      day,
      week: assignments?.reduce((week, row) => ({
        assigned: week.assigned + row.weekAssigned,
        completed: week.completed + row.weekCompleted,
        waiting: week.waiting + row.grading,
      }), { assigned: 0, completed: 0, waiting: 0 }) ?? null,
      rhythm: rhythm && {
        days: Array.from({ length: 7 }, (_, index) => {
          const date = addDays(weekStart, index);
          return { date, studied: studied.has(date) };
        }),
        streak,
        streakCapped: streak === MAX_STREAK_DAYS,
      },
      review,
    },
  };
}

export type DeskProgress = Awaited<ReturnType<typeof readDeskProgress>>['desk'];
