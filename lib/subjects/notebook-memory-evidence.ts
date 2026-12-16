import { independentBriefAttemptRowsSql } from './brief-evidence.ts';

// This projects only a bounded window's confirmed aggregate; no note, raw answer, correction,
// names or skill metadata are returned. Bind [fromBerlinDay, throughBerlinDay].
export const notebookMemoryEvidenceSql = `SELECT json_array('memory-review-v1',
  count(*), count(DISTINCT a.day), max(a.day),
  count(CASE WHEN g.result='correct' THEN 1 END),
  count(CASE WHEN g.result='partial' THEN 1 END),
  count(CASE WHEN g.result='incorrect' THEN 1 END))
  ${independentBriefAttemptRowsSql}
  AND a.day BETWEEN ? AND ? AND date(a.day)=a.day AND julianday(sub.created_at) IS NOT NULL
  AND sub.status='graded' AND a.current_grade_id=g.id AND g.superseded_by IS NULL
  AND g.result IN ('correct','partial','incorrect')`;

// The automatic weekly profile uses only final work from completed lessons, within
// the same notebook and owner; the older private-note proposal retains its scope.
export const weeklyProfileEvidenceSql = notebookMemoryEvidenceSql + `
  AND EXISTS(SELECT 1 FROM learning_lessons l WHERE l.id=a.lesson_id
    AND l.user_id=a.learner_id AND l.subject_id=a.subject_id AND l.completed_at IS NOT NULL)`;

/** One strict outcome-free predicate for the canonical review and ordinary teaching.
 * Other historical review/pilot consumers keep their existing contract. */
export const finalizedWeeklyPracticeEvidenceSql = (asOf:string) => weeklyProfileEvidenceSql+`
  AND a.context='lesson' AND julianday(a.created_at)<=julianday(${asOf})
  AND julianday(g.created_at)<=julianday(${asOf}) AND julianday(sub.graded_at)<=julianday(${asOf})
  AND (length(trim(coalesce(a.answer,'')))>0 OR json_array_length(
    CASE WHEN json_valid(a.attachment_ids) THEN a.attachment_ids ELSE '[]' END)>0)
  AND NOT EXISTS(SELECT 1 FROM disputes d WHERE d.attempt_id=a.id AND d.learner_id=a.learner_id
    AND d.status IN ('open','rechecking','needs_human','item_void'))
  AND EXISTS(SELECT 1 FROM learning_lessons l WHERE l.id=a.lesson_id AND l.user_id=a.learner_id
    AND l.subject_id=a.subject_id AND julianday(l.completed_at)<=julianday(${asOf}))`;

const minAttempts = 6;
const minDays = 2;

/** With sparse or inconsistent evidence, make no proposed note and no claim about the learner's level. */
export function memoryEvidenceNote(value: unknown): string | null {
  if (!Array.isArray(value) || value.length!==7 || value[0]!=='memory-review-v1') return null;
  const [ ,count,days,end,correct,partial,incorrect ]=value;
  if (![count,days,correct,partial,incorrect].every(n=>Number.isSafeInteger(n)&&n>=0) ||
      count<minAttempts || days<minDays || days>count || days>30 ||
      count!==correct+partial+incorrect || typeof end!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return null;
  return `Kết quả đến ${end}: ${count} câu tự làm lần đầu trong ${days} ngày, ${correct} đúng, ${partial} đúng một phần, ${incorrect} chưa đúng.`;
}

/** Preserve every existing character. Never silently trim, replace, overflow or double-append text. */
export function appendMemoryEvidenceNote(human: string, proposal: string): string | null {
  if (!proposal || human.split('\n').includes(proposal)) return null;
  const joined = human ? human+'\n\n'+proposal : proposal;
  return joined.length<=4000 ? joined : null;
}

/** ISO dates computed from the Berlin calendar day rather than a fixed 168-hour subtraction. */
export function previousProfileWeek(day: string) {
  function offset(days:number) {
    const date=new Date(day+'T00:00:00Z');
    date.setUTCDate(date.getUTCDate()+days);
    return date.toISOString().slice(0,10);
  }
  const elapsed=(new Date(day+'T00:00:00Z').getUTCDay()+6)%7;
  return {from:offset(-elapsed-7),through:offset(-elapsed-1)};
}

// Automatic owner-facing evidence stays local. Only ordinary adult notebooks
// without delegated guardians may change an already authorized authoring flag.
export const weeklyPracticeAuthorRoleSql = `EXISTS(SELECT 1 FROM user u JOIN learner_settings c ON c.user_id=u.id
  WHERE u.id=s.learner_id AND u.status='active' AND c.role='adult')
  AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=s.learner_id)`;

export function weeklyPracticePriority(value:unknown){
  if (!Array.isArray(value) || !memoryEvidenceNote(value)) return null;
  // This is a conservative teaching choice, not a level or mastery estimate.
  // Two or more non-correct attempts and at least one third of the reviewed
  // work warrants an example without changing the learner's chosen content.
  if (Number(value[5])+Number(value[6])>=2 && 3*(Number(value[5])+Number(value[6]))>=Number(value[1]))
    return 'example';
  return null;
}
