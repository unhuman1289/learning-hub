import { ApiError } from '../api-error.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import type { SpeakingLocale } from '../speaking/contracts.ts';

export const unlinkedReaderSql = `NOT EXISTS(SELECT 1 FROM language_assignments a
  JOIN language_journey_steps st ON st.assignment_id=a.id WHERE a.reader_lesson_id=l.id)`;
export const unlinkedSpeakingSql = `NOT EXISTS(SELECT 1 FROM language_journey_steps st WHERE st.assignment_id=a.id)`;

export const journeyStatesCtes = `journey_steps AS MATERIALIZED (
  SELECT j.id journey_id,st.ordinal,st.label,st.optional,st.revision,st.deferred_at,a.id assignment_id,
    a.reader_lesson_id,a.est_minutes,json_extract(a.scenario,'$.locale') call_locale,
    CASE WHEN a.skill='speak' THEN a.completed_at WHEN sub.status NOT IN ('graded') THEN NULL
      ELSE l.completed_at END completed_at,
    CASE
      WHEN a.skill='speak' AND a.completed_at IS NOT NULL THEN 'completed'
      WHEN a.skill='speak' AND st.deferred_at IS NOT NULL THEN 'deferred'
      WHEN sub.status IN ('grading','deferred') THEN 'submitted'
      WHEN sub.status='failed' THEN 'feedback'
      WHEN l.completed_at IS NOT NULL THEN 'completed'
      WHEN l.draft<>'{}' AND EXISTS(
        SELECT 1 FROM json_each(l.draft) d
        LEFT JOIN attempts last ON last.id=(SELECT recent.id FROM attempts recent
          WHERE recent.learner_id=j.learner_id AND recent.lesson_id=l.id AND recent.item_id=d.key AND recent.status<>'void'
          ORDER BY recent.attempt_no DESC LIMIT 1)
        WHERE (trim(coalesce(json_extract(d.value,'$.answer'),'')) NOT IN ('','[]','{}')
          OR coalesce(json_array_length(d.value,'$.attachmentIds'),0)>0)
          AND (coalesce(json_extract(d.value,'$.answer'),'') IS NOT last.answer
            OR coalesce(json_extract(d.value,'$.attachmentIds'),'[]') IS NOT last.attachment_ids)
      ) THEN 'draft'
      WHEN sub.status='graded' THEN 'feedback'
      ELSE 'ready'
    END state,
    EXISTS(SELECT 1 FROM attempts att JOIN grades g ON g.id=att.current_grade_id AND g.attempt_id=att.id
      WHERE att.lesson_id=l.id AND att.learner_id=j.learner_id AND att.status='graded'
        AND g.result IN ('incorrect','partial') AND NOT EXISTS(SELECT 1 FROM attempts newer
          WHERE newer.lesson_id=l.id AND newer.item_id=att.item_id AND newer.attempt_no>att.attempt_no)) correction
  FROM journey_scope j JOIN language_journey_steps st ON st.journey_id=j.id JOIN language_assignments a ON a.id=st.assignment_id
  LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id AND l.user_id=j.learner_id AND l.subject_id=j.subject_id
  LEFT JOIN submissions sub ON sub.id=(SELECT recent.id FROM submissions recent WHERE recent.learner_id=j.learner_id AND recent.lesson_id=l.id
    ORDER BY recent.created_at DESC,recent.id DESC LIMIT 1)
), journey_states AS MATERIALIZED (
  SELECT journey_id,sum(est_minutes) minutes,
    CASE WHEN count(*) FILTER(WHERE optional=0)>0 AND count(*) FILTER(WHERE optional=0 AND state<>'completed')=0
      THEN max(completed_at) FILTER(WHERE optional=0) END core_completed_at,
    CASE WHEN count(*) FILTER(WHERE state<>'completed')=0 THEN max(completed_at) END completed_at,
    CASE WHEN count(*) FILTER(WHERE optional=0 AND state='submitted')>0 THEN 'grading'
      WHEN count(*) FILTER(WHERE optional=0 AND state<>'completed' AND correction)>0 THEN 'correction'
      WHEN count(*) FILTER(WHERE state<>'completed')=0 THEN 'completed'
      WHEN count(*) FILTER(WHERE optional=0 AND state<>'completed')=0 THEN 'core_completed'
      WHEN count(*) FILTER(WHERE state<>'ready')>0 THEN 'in_progress'
      ELSE 'not_started' END state
  FROM journey_steps GROUP BY journey_id
)`;

const parentFields = `j.id,j.subject_id AS subjectId,s.title AS subjectTitle,s.weight,j.title,j.situation,j.goal,
  j.learning_day AS assignedDay,s.status AS subjectStatus,summary.minutes,summary.core_completed_at AS coreCompletedAt,
  summary.completed_at AS completedAt`;
const stepFields = `ordinal,label,optional,revision,assignment_id AS assignmentId,reader_lesson_id AS lessonId,
  call_locale AS callLocale,state,correction`;

type StepState = 'ready' | 'draft' | 'submitted' | 'feedback' | 'completed' | 'deferred' | 'unavailable';
type RawStep = {
  ordinal: number; label: string; optional: number; revision: number; assignmentId: string; lessonId: string | null;
  callLocale: SpeakingLocale | null; state: StepState; correction: number;
};
type Parent = {
  id: string; subjectId: string; subjectTitle: string; weight: number; title: string; situation: string; goal: string;
  assignedDay: string; subjectStatus: string; minutes: number; coreCompletedAt: string | null; completedAt: string | null;
};
function stepView({callLocale,...step}: RawStep, locale: SpeakingLocale | null) {
  return {...step,state:callLocale && callLocale!==locale && step.state==='ready' ? 'unavailable' as const : step.state};
}
function currentStep(steps: Omit<RawStep,'callLocale'>[]) {
  const required = steps.filter(step=>!step.optional);
  return required.find(step=>step.state==='ready' || step.state==='draft' || step.state==='feedback') ??
    required.find(step=>step.state==='submitted') ?? null;
}

export async function readJourney(db: EvidenceDb, learner: string, id: string, day: string, getLocale: (subject:string)=>Promise<SpeakingLocale|null>) {
  const row = await db.prepare(`WITH journey_scope AS (
    SELECT * FROM language_journeys WHERE learner_id=? AND id=? AND learning_day<=?
  ), ${journeyStatesCtes}
  SELECT ${parentFields},(SELECT json_group_array(json_object(
    'ordinal',ordinal,'label',label,'optional',optional,'revision',revision,'assignmentId',assignmentId,
    'lessonId',lessonId,'callLocale',callLocale,'state',state,'correction',correction))
    FROM (SELECT ${stepFields} FROM journey_steps WHERE journey_id=j.id ORDER BY ordinal)) AS steps
  FROM journey_scope j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
  JOIN journey_states summary ON summary.journey_id=j.id`).bind(learner,id,day).first<Parent & {steps:string}>();
  if (!row) return null;
  const {steps:raw,weight,...parent} = row;
  void weight;
  const saved = JSON.parse(raw) as RawStep[];
  const locale = saved.some(step=>step.callLocale && step.state==='ready') ? await getLocale(parent.subjectId) : null;
  const steps = saved.map(step=>stepView(step,locale));
  return {...parent,steps,nextOrdinal:currentStep(steps)?.ordinal ?? null};
}

/** The notebook/desk keeps only its latest scenario and a pointer to the current reader. */
export async function readCurrentJourneys(db: EvidenceDb, learner:string, day:string, subject?:string) {
  const {results=[]} = await db.prepare(`WITH journey_scope AS (
    SELECT j.* FROM language_journeys j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
    WHERE j.learner_id=?1 AND j.learning_day<=?2 AND s.status='active' AND (?3 IS NULL OR s.id=?3)
      AND (j.learning_day=?2 OR EXISTS(
        SELECT 1 FROM language_journey_steps st JOIN language_assignments a ON a.id=st.assignment_id
        JOIN learning_lessons l ON l.id=a.reader_lesson_id
        WHERE st.journey_id=j.id AND st.optional=0 AND (l.completed_at IS NULL OR EXISTS(
          SELECT 1 FROM submissions current WHERE current.id=(
            SELECT recent.id FROM submissions recent WHERE recent.learner_id=j.learner_id AND recent.lesson_id=l.id
            ORDER BY recent.created_at DESC,recent.id DESC LIMIT 1
          ) AND current.status<>'graded'
        ))
      ))
  ), ${journeyStatesCtes}, next_steps AS (
    SELECT *,row_number() OVER (PARTITION BY journey_id ORDER BY state='submitted',ordinal) AS position
    FROM journey_steps WHERE optional=0 AND state<>'completed'
  )
  SELECT ${parentFields},n.reader_lesson_id AS lessonId,n.ordinal,n.label,n.state,n.correction,
    (SELECT count(*) FROM journey_steps st WHERE st.journey_id=j.id) AS stepCount
  FROM journey_scope j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
  JOIN journey_states summary ON summary.journey_id=j.id LEFT JOIN next_steps n ON n.journey_id=j.id AND n.position=1
  WHERE summary.core_completed_at IS NULL OR j.learning_day=?2
  ORDER BY (summary.core_completed_at IS NOT NULL),j.learning_day,j.id`)
    .bind(learner,day,subject ?? null).all<Parent & {
      lessonId:string|null; ordinal:number|null; label:string|null; state:StepState|null; correction:number|null; stepCount:number;
    }>();
  return results;
}

export async function setJourneyStepDeferred(db:EvidenceDb,learner:string,journey:string,ordinal:number,revision:number,deferred:boolean,now:Date,day:string) {
  const {meta} = await db.prepare(`UPDATE language_journey_steps SET deferred_at=?,revision=revision+1
    WHERE journey_id=? AND ordinal=? AND revision=? AND optional=1 AND (deferred_at IS NOT NULL)<>?
      AND EXISTS(SELECT 1 FROM language_journeys j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
        JOIN language_assignments a ON a.id=language_journey_steps.assignment_id
        WHERE j.id=journey_id AND j.learner_id=? AND j.learning_day<=? AND s.status='active' AND a.completed_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM speaking_calls c WHERE c.assignment_id=language_journey_steps.assignment_id
        AND c.learner_id=? AND c.status IN ('open','uncertain') AND c.abandoned_at IS NULL)`)
    .bind(deferred ? now.toISOString() : null,journey,ordinal,revision,Number(deferred),learner,day,learner).run();
  if (meta.changes) return;
  const current = await db.prepare(`SELECT st.revision,st.deferred_at,a.completed_at
    FROM language_journey_steps st JOIN language_journeys j ON j.id=st.journey_id
    JOIN language_assignments a ON a.id=st.assignment_id
    WHERE j.learner_id=? AND j.id=? AND j.learning_day<=? AND st.ordinal=? AND st.optional=1`)
    .bind(learner,journey,day,ordinal).first<{revision:number;deferred_at:string|null;completed_at:string|null}>();
  if (!current) throw new ApiError(404,'Không tìm thấy bước tùy chọn.');
  if (!current.completed_at && (current.deferred_at!==null)===deferred &&
      (current.revision===revision || current.revision===revision+1)) return;
  throw new ApiError(409,'Bước học đã thay đổi. Hãy xem lại tình huống.');
}

export async function journeyCallDeferred(db:EvidenceDb,learner:string,assignment:string) {
  return !!await db.prepare(`SELECT 1 FROM language_journey_steps st JOIN language_journeys j ON j.id=st.journey_id
    WHERE st.assignment_id=? AND j.learner_id=? AND st.deferred_at IS NOT NULL`).bind(assignment,learner).first();
}
