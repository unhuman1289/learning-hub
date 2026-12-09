import { goalLanguageCriteria, type GoalLanguageModality } from '../contracts/goal-assignment.ts';
import type { EvidenceDb } from '../evidence/submit.ts';

const unitPrefix = '(?:da|[qryzafpnμmcdhkMGTPEZYRQ])?';
const unitSymbol = 'm|g|s|A|K|mol|cd|rad|sr|Hz|N|Pa|J|W|C|V|F|Ω|S|Wb|T|H|lm|lx|Bq|Gy|Sv|kat|L|l|t|eV';
// Products written with separators already split into runs. Only join factors
// in familiar compact notation, so ordinary words do not split into SI atoms.
const compactUnit = `${unitPrefix}(?:[WAV]h|VA(?:r)?|[Ng]m)|mmHg`;
const unit = new RegExp(`^(?:${unitPrefix}(?:${unitSymbol}|bar|cal|Eq)|${compactUnit}|BTU|IU|mcg|Torr|ppm|ppb)$`, 'iu');
// Keep ordinary words with these spellings. VA and nA still match as units.
const unitWordCollisions = new Set(['das', 'Das', 'va', 'Va', 'na', 'Na']);
const otherSymbols = new Set([
  'min', 'h', 'hr', 'd', 'wk', 'in', 'ft', 'yd', 'mi', 'nmi', 'oz', 'lb', 'lbs', 'st',
  'fl', 'pt', 'qt', 'gal', 'mph', 'kph', 'rpm', 'psi',
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh',
  'log', 'ln', 'exp', 'lim', 'max', 'mod', 'sqrt', 'abs', 'gcd', 'lcm',
]);

const number = /\p{N}/u;
const measurementGap = /^[\s%°():=+−-]*$/u;

function isMeasurementCode(run: string, onlyWord: boolean) {
  // Keep the ordinary German clock label, including short replies like "8 Uhr."
  if (run === 'Uhr' || run.length > 6 || !/^[a-z]+$/i.test(run)) return false;
  return (onlyWord && run.length <= 3) || /[A-Z]/.test(run.slice(1)) || /^[b-df-hj-np-tv-z]{2,}$/i.test(run);
}

/** Pragmatic floor shared by model solutions and learner answers. The rubric still judges meaning and target language. */
export function hasLanguageExpression(text: string) {
  const normalized = text.normalize('NFKC');
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(normalized)) return true;
  // Keep alphanumeric identifiers intact so their letters cannot earn writing credit.
  const tokens = [...normalized.matchAll(/[\p{L}\p{M}\p{N}]+/gu)];
  const words = tokens.flatMap((token, index) => {
    const [run] = token;
    return !number.test(run) && (!unit.test(run) || unitWordCollisions.has(run)) &&
      !otherSymbols.has(run.toLowerCase()) ? [{token, index}] : [];
  });
  const singleCodeCandidate = words.length === 1 && !/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/u.test(normalized);
  let shortRuns = 0;
  for (const {token, index} of words) {
    const [run] = token;
    if (isMeasurementCode(run, singleCodeCandidate)) {
      const previous = tokens[index - 1], next = tokens[index + 1];
      // A neighbouring quantity can have measurement punctuation, but a comma
      // separating a reply from a number (e.g. "Yes, 8.") is a word boundary.
      if ((previous && number.test(previous[0]) &&
          measurementGap.test(normalized.slice(previous.index + previous[0].length, token.index))) ||
          (next && number.test(next[0]) &&
          measurementGap.test(normalized.slice(token.index + run.length, next.index)))) continue;
    }
    const letters = run.match(/\p{L}/gu)?.length ?? 0;
    if (letters >= 3 || (letters === 2 && ++shortRuns === 2)) return true;
  }
  return false;
}

export async function goalWriteItems(db: EvidenceDb, learner: string, subject: string, lesson: string) {
  const {results = []} = await db.prepare(`SELECT json_extract(mapping.value,'$.id') AS id
    FROM goal_assignments assignment
    CROSS JOIN json_each(assignment.metadata,'$.steps') step
    CROSS JOIN json_each(step.value,'$.items') mapping
    WHERE assignment.lesson_id=? AND assignment.learner_id=? AND assignment.subject_id=?
      AND json_extract(mapping.value,'$.modality')='write' AND json_extract(mapping.value,'$.competency')='write'`)
    .bind(lesson,learner,subject).all<{id:string}>();
  return new Set(results.map(row=>row.id));
}

export const storedWritingEvidenceSql = `EXISTS(SELECT 1 FROM json_each(g.rubric_scores) criterion
  WHERE json_extract(criterion.value,'$.criterion')='${goalLanguageCriteria.write}'
    AND json_type(criterion.value,'$.points') IN ('integer','real')
    AND json_extract(criterion.value,'$.points')>0
    AND json_type(criterion.value,'$.languageExpression')='true')`;

/**
 * Only explicit language practice in the learner-authored goal can authorize
 * new language evidence. Instructional medium, title, source and model labels
 * never authorize it. Unrecognized goals still use the same lesson pipeline.
 */
export function goalLanguageModalities(goal: string, hasSource: boolean): GoalLanguageModality[] {
  const request = goal.normalize('NFC').trim().toLowerCase();
  if (!/\btiếng\s+\p{L}+/u.test(request)) return [];
  const explicit = /^(?:tôi muốn |em muốn )?(?:luyện(?: tập)?|học|ôn)\s+/u.test(request);
  if (!explicit) return [];
  const exchange = /(?:hỏi lại|đổi lịch|xác nhận (?:lịch|giờ)|đặt lịch|trả lời tin nhắn|hội thoại)/u.test(request);
  const reading = /(?:^|\s)(?:đọc hiểu|đọc và hiểu|đọc tin nhắn|kỹ năng đọc)(?:\s|$)/u.test(request);
  const writing = /(?:^|\s)(?:viết|soạn tin nhắn|ngữ pháp|kỹ năng viết)(?:\s|$)/u.test(request);
  const study = /^(?:tôi muốn |em muốn )?(?:luyện(?: tập)?|học|ôn)\s+tiếng\s+/u.test(request);
  const modes: GoalLanguageModality[] = [];
  if (hasSource && (exchange || reading || study)) modes.push('read');
  if (exchange || writing || study) modes.push('write');
  return modes;
}

export function hasGoalLanguageCriterion(modality: GoalLanguageModality, skill: string,
  rubric: readonly {criterion:string;skill?:string}[] | undefined) {
  return rubric?.some(criterion=>criterion.criterion===goalLanguageCriteria[modality] && criterion.skill===skill) ?? false;
}
