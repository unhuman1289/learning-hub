import type { EvidenceDb } from './evidence/submit.ts';
import { berlinHour, greetingFor, readGreetingFacts } from "./greeting.ts";
import { tutorAddress, type TutorSelf } from "./tutor/address.ts";
import { readDaySql, toStudyDay } from './study-sql.ts';
import { berlinDay } from './daily-policy.ts';
import { hasLessonAnswer } from './lesson-v2/answer.ts';
import type { LessonItemAny } from './contracts/lesson-package-v3.ts';
import type { LanguageSkill } from './contracts/language-plan.ts';
import { readCurrentJourneys,unlinkedReaderSql } from './lesson-v2/journey.ts';
import { openCorrectionSql, readAssignmentSummaries, type AssignmentSummary } from './lesson-v2/assignment-summary.ts';
import { readOpenSpeakingAssignments } from './lesson-v2/language-assignments.ts';
import { speakingUnavailable, type SpeakingLocale } from './speaking/contracts.ts';
import { readySpeakingLocale, type SpeakingBindings } from './speaking/store.ts';
export type TodayItem = {
  id: string;
  lessonId: string | null;
  journey?: { situation:string; goal:string; ordinal:number|null; label:string|null; count:number; status:string|null };
  speakingId?: string;
  speakingSuspended?: boolean;
  languageSkill?: LanguageSkill;
  subjectId: string;
  title: string;
  subjectTitle: string;
  category: 'correction' | 'review' | 'unfinished' | 'new' | 'exploration';
  minutes: number;
  reason: string;
  optional: boolean;
  hasWork?: boolean;
  hasDraft?: boolean;
  codeStarters?: Record<string, string>;
  hasFeedback?: boolean;
  assignedDay: string | null;
};
const rank = { correction: 0, review: 1, unfinished: 2, new: 3, exploration: 4 };
type WeightedTodayItem = TodayItem & { weight?: number };
const compareToday = (a: WeightedTodayItem, b: WeightedTodayItem) =>
  Number(!!a.speakingSuspended) - Number(!!b.speakingSuspended) ||
  Number(!a.lessonId && !a.speakingId && !a.journey) - Number(!b.lessonId && !b.speakingId && !b.journey) ||
  rank[a.category] - rank[b.category] || (b.weight ?? 0) - (a.weight ?? 0) || a.id.localeCompare(b.id, 'en');

export function sortToday(rows: WeightedTodayItem[], minutes: number, target: number) {
  return [...rows].sort(compareToday).map((r) => ({ ...r, optional: minutes >= target }));
}
/** Both entry points use the same open, active, unsnoozed lessons and due reviews. */
async function todayRows(db: EvidenceDb, learner: string, day: string, callLocale: (subject: string) => Promise<SpeakingLocale | null>, subject?: string) {
  const [{ results = [] }, { results: due = [] }, speaking, journeys] = await Promise.all([
    db
    .prepare(
      `SELECT l.id,l.subject_id,json_extract(l.payload,'$.title') AS title,l.assigned_date,l.slot,l.kind,l.est_minutes,s.title AS subject_title,s.weight,s.system_kind,l.language_skill,
 ${openCorrectionSql} AS correction,
 EXISTS(SELECT 1 FROM attempts a WHERE a.lesson_id=l.id) AS has_work,
 (SELECT json_group_object(i.item_id,json_extract(i.payload,'$.starter'))
  FROM lesson_items i WHERE i.lesson_id=l.id AND i.learner_id=l.user_id AND i.input_kind='code') AS code_starters,
 CASE WHEN l.draft='{}' THEN '[]' ELSE (SELECT json_group_array(json_object('input',json_extract(i.payload,'$.input'),
   'starter',json_extract(i.payload,'$.starter'),'answer',json_extract(d.value,'$.answer'),
   'photos',json_array_length(d.value,'$.attachmentIds')))
  FROM json_each(l.draft) d JOIN lesson_items i ON i.lesson_id=l.id AND i.learner_id=l.user_id AND i.item_id=d.key
  LEFT JOIN attempts a ON a.lesson_id=l.id AND a.learner_id=l.user_id AND a.item_id=i.item_id
    AND a.attempt_no=(SELECT max(last.attempt_no) FROM attempts last
      WHERE last.lesson_id=l.id AND last.learner_id=l.user_id AND last.item_id=i.item_id)
  WHERE a.id IS NULL OR coalesce(json_extract(d.value,'$.answer'),'')<>a.answer
    OR coalesce(json_extract(d.value,'$.attachmentIds'),'[]')<>a.attachment_ids) END AS draft_candidates,
 EXISTS(SELECT 1 FROM attempts a JOIN grades g ON g.id=a.current_grade_id JOIN ai_jobs j ON j.id=g.job_id
   WHERE a.lesson_id=l.id AND a.learner_id=l.user_id AND g.grader='ai' AND j.status='succeeded') AS has_feedback
 FROM learning_lessons l JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id WHERE l.user_id=? AND l.completed_at IS NULL AND s.status='active' AND (l.snoozed_until IS NULL OR l.snoozed_until<=?) AND l.package_version IN ('2','3') AND ${unlinkedReaderSql} ${subject ? 'AND s.id=?' : ''} ORDER BY l.assigned_date,l.id`,
    )
    .bind(learner, day, ...(subject ? [subject] : []))
    .all<Record<string, unknown>>(),
    db
    .prepare(
      `SELECT st.subject_id,s.title,s.weight,count(*) AS n FROM skill_states st
       JOIN subjects s ON s.id=st.subject_id AND s.learner_id=st.learner_id
       JOIN skills sk ON sk.id=st.skill_id AND sk.learner_id=st.learner_id AND sk.subject_id=st.subject_id
       WHERE st.learner_id=? AND st.next_review_day<=? AND s.status='active' AND sk.status='active'
         AND NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE l.user_id=st.learner_id AND l.subject_id=st.subject_id
           AND l.slot='review' AND l.completed_at IS NULL AND l.package_version IN ('2','3')
           AND (l.snoozed_until IS NULL OR l.snoozed_until<=?))
         ${subject ? 'AND s.id=?' : ''} GROUP BY st.subject_id`,
    )
    .bind(learner, day, day, ...(subject ? [subject] : []))
    .all<{ subject_id: string; title: string; weight: number; n: number }>(),
    readOpenSpeakingAssignments(db,learner,day,subject),
    readCurrentJourneys(db,learner,day,subject),
  ]);
  const rows: WeightedTodayItem[] = results.map((r) => ({
    id: String(r.id),
    lessonId: String(r.id),
    ...(r.language_skill ? { languageSkill: r.language_skill as LanguageSkill } : {}),
    subjectId: String(r.subject_id),
    title: String(r.title),
    subjectTitle: String(r.subject_title),
    category:
      r.correction === 1
        ? 'correction'
        : r.slot === 'review' || r.kind === 'review' || r.kind === 'remediation'
          ? 'review'
          : r.slot === 'extra'
            ? r.system_kind === 'explore' ? 'exploration' : 'new'
            : r.assigned_date === day
              ? 'new'
              : 'unfinished',
    minutes: Number(r.est_minutes),
    reason:
      r.correction === 1
        ? 'Có câu cần sửa lại'
        : r.kind === 'review' || r.kind === 'remediation' || r.slot === 'review'
          ? 'Ôn tập'
          : r.slot === 'extra' && r.system_kind !== 'explore'
          ? 'Bài mới'
          : r.assigned_date === day
            ? r.kind === 'new' || !r.kind ? 'Bài mới hôm nay' : 'Bài hôm nay'
            : 'Làm tiếp bài hôm trước',
    optional: false,
    hasWork: r.has_work === 1,
    ...(r.code_starters && r.code_starters !== '{}' ? { codeStarters: JSON.parse(String(r.code_starters)) as Record<string, string> } : {}),
    hasDraft: (JSON.parse(String(r.draft_candidates ?? '[]')) as {
      input: LessonItemAny['input']; starter: string | null; answer: string | null; photos: number | null;
    }[]).some(({ input, starter, answer, photos }) => !!photos || hasLessonAnswer(input, answer ?? '', starter)),
    hasFeedback: r.has_feedback === 1,
    assignedDay: String(r.assigned_date),
    weight: Number(r.weight),
  }));
  for (const row of journeys) {
    rows.push({
      id:row.id,lessonId:row.lessonId,subjectId:row.subjectId,subjectTitle:row.subjectTitle,title:row.title,
      assignedDay:row.assignedDay,minutes:row.minutes,weight:row.weight,optional:false,
      hasDraft:row.state==='draft',hasWork:row.state!==null && row.state!=='ready',
      category:row.correction ? 'correction' : row.assignedDay===day ? 'new' : 'unfinished',
      reason:row.state==='submitted' ? 'Đã nộp · đang chờ lời phê' : row.completedAt ? 'Đã hoàn thành'
        : row.coreCompletedAt ? 'Đã xong phần chính · có thể luyện thêm' : row.goal,
      journey:{situation:row.situation,goal:row.goal,ordinal:row.ordinal,label:row.label,count:row.stepCount,status:row.state},
    });
  }
  const callLocales = new Map(await Promise.all([...new Set(speaking.map(row=>row.subjectId))]
    .map(async id=>[id,await callLocale(id)] as const)));
  for (const { id,subjectId,subjectTitle,title,assignedDay,minutes,weight,locale } of speaking) {
    const suspended = callLocales.get(subjectId) !== locale;
    rows.push({ id,subjectId,subjectTitle,title,assignedDay,minutes,weight,lessonId:null,speakingId:id,languageSkill:'speak',
      ...(suspended && {speakingSuspended:true}),
      category:assignedDay===day ? 'new' : 'unfinished',reason:suspended ? speakingUnavailable : 'Tình huống luyện nói',optional:false });
  }
  for (const r of due)
    rows.push({
      id: 'due:' + r.subject_id,
      lessonId: null,
      subjectId: r.subject_id,
      subjectTitle: r.title,
      title: 'Ôn lại ' + r.n + ' kỹ năng',
      category: 'review',
      minutes: 0,
      reason: '',
      optional: false,
      assignedDay: null,
      weight: r.weight,
    });
  return rows;
}

export async function todayForNotebook(db: EvidenceDb, learner: string, subject: string, now: Date, callLocale = Promise.resolve<SpeakingLocale | null>(null)) {
  return (await todayRows(db, learner, berlinDay(now), () => callLocale, subject)).sort(compareToday);
}

/** `hour` is the learner's own clock hour (greeting words only); without it the greeting follows Berlin. */
export async function todayFor(db: EvidenceDb, learner: string, now = new Date(), viewer = learner, hour: number | null = null, speaking: SpeakingBindings = {}) {
  const day = berlinDay(now);
  const [setting, { results: studyRows = [] }, rows, summaries, facts] = await Promise.all([
    db
      .prepare(`SELECT st.daily_target_minutes, coalesce(nullif(trim(st.display_name),''),u.name) name,
        st.tutor_self, st.tutor_call, coalesce(st.tutor_enabled,1) AS tutor_enabled,
        EXISTS(SELECT 1 FROM ai_jobs j JOIN submissions sub ON sub.ai_job_id=j.id AND sub.learner_id=j.learner_id
          JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
          WHERE j.learner_id=u.id AND j.kind='assess' AND j.status IN ('queued','leased')
          AND j.expires_at>? AND sub.status IN ('grading','deferred') AND s.status='active') AS awaiting_grade
        FROM "user" u LEFT JOIN learner_settings st ON st.user_id=u.id WHERE u.id=?`)
      .bind(now.toISOString(), learner)
      .first<{ daily_target_minutes: number | null; name: string;
        tutor_self: TutorSelf | null; tutor_call: string | null; tutor_enabled: number; awaiting_grade: number }>(),
    db
    .prepare(readDaySql)
    .bind(learner, day)
    .all<{ track: string; seconds: number }>(),
    todayRows(db, learner, day, id=>readySpeakingLocale(db,speaking,learner,id)),
    readAssignmentSummaries(db,learner,day),
    viewer === learner ? readGreetingFacts(db, learner, now) : null,
  ]);
  const study = toStudyDay(day, studyRows, setting?.daily_target_minutes);
  const drafts = new Set(rows.filter(row=>row.hasDraft).map(row=>row.lessonId));
  const assignmentSummaries: AssignmentSummary[] = summaries.map(({maybeDrafts,...summary})=>{
    const entered = (JSON.parse(maybeDrafts) as string[]).filter(id=>drafts.has(id)).length;
    return {...summary,notStarted:summary.notStarted-entered,inProgress:summary.inProgress+entered};
  });
  const minutes = Object.values(study.seconds).reduce<number>((sum, seconds) => sum + (seconds ?? 0), 0) / 60;
  const { targetMinutes } = study;
  const name = setting?.name ?? "bạn";
  const address = tutorAddress(setting, name);
  const greeting = facts
    ? greetingFor({ ...facts, minutesToday: minutes, targetMinutes, awaitingGrade: setting?.awaiting_grade === 1 },
      { name, day, hour: hour ?? berlinHour(now), address })
    : { hello: `Bàn của ${name}`, cheer: null, kind: null };
  return {
    greeting,
    tutor: viewer === learner ? { ...address, enabled: setting?.tutor_enabled === 1 } : null,
    day,
    minutes,
    targetMinutes,
    study,
    items: sortToday(rows, minutes, targetMinutes),
    assignmentSummaries,
  };
}
