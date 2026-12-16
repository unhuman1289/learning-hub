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
