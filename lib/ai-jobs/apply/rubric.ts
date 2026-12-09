import type {AssessContext, AssessResult} from '../../contracts/ai-common.ts';
import {goalLanguageCriteria} from '../../contracts/goal-assignment.ts';
import {ambiguousCriteria, criterionIdentity} from '../../lesson-v2/rubric.ts';
import {hasLanguageExpression} from '../goal-language-evidence.ts';

type Grade = AssessResult['grades'][number];
type Attempt = AssessContext['attempts'][number];
export type RubricIssue = {path: string; code: string; detail: string; message: string};

export const ambiguousRubricMessage = 'Không thể chấm vì tiêu chí của bài bị trùng hoặc thiếu tên.';
export class AmbiguousRubricError extends Error {
  constructor() { super(ambiguousRubricMessage); }
}

export function hasAmbiguousRubric(attempts: readonly Attempt[], recheck: boolean) {
  return attempts.some(a => (recheck || !a.autoGrade) && a.rubric && ambiguousCriteria(a.rubric).length);
}

/** Match a complete set once, preserving the snapshot names and their point limits. */
export function matchRubricScores(g: Grade, a: Attempt) {
  const rubric = a.rubric ?? [];
  if (g.rubricScores.length !== rubric.length || ambiguousCriteria(rubric).length) return null;
  const remaining = new Map(rubric.map(row => [criterionIdentity(row.criterion), row]));
  const matches = [];
  for (const score of g.rubricScores) {
    const key = criterionIdentity(score.criterion);
    const expected = remaining.get(key);
    if (!expected) return null;
    remaining.delete(key);
    matches.push({score: {...score, criterion: expected.criterion}, max: expected.points});
  }
  return matches;
}

export function storedRubricScores(grade: Grade, attempt: Attempt, writingAnswer?: string) {
  const expression = writingAnswer !== undefined && hasLanguageExpression(writingAnswer);
  return matchRubricScores(grade, attempt)!.map(({score}) =>
    expression && score.criterion === goalLanguageCriteria.write && score.points > 0
      ? {...score, languageExpression: true}
      : score);
}

/** The same rubric checks for saved submissions, rechecks and synthetic calibration. */
export function rubricIssues(g: Grade, a: Attempt, path: string): RubricIssue[] {
  const issues: RubricIssue[] = [];
  const add = (p: string, detail: string, message: string) => issues.push({path:p,code:'schema',detail,message});
  const rubric = a.rubric ?? [];
  if (ambiguousCriteria(rubric).length) {
    add(path + '/rubricScores', 'rubric_identity', ambiguousRubricMessage);
    return issues;
  }
  if (g.result === 'ungradable') {
    if (!g.feedback.trim() || g.score !== 0)
      add(path,'ungradable_score','Câu không chấm được cần lý do và score 0.');
    if (g.rubricScores.length && (!matchRubricScores(g, a)?.every(({score, max}) => score.points === 0 && score.max === max)))
      add(path + '/rubricScores','rubric_criterion','Nếu gửi điểm tiêu chí cho câu không chấm được, mỗi tiêu chí cần đúng tên, điểm tối đa và có điểm 0.');
    return issues;
  }
  if (g.rubricScores.length !== rubric.length) {
    add(path + '/rubricScores','rubric_count','Cần điểm cho đúng từng tiêu chí rubric.');
    return issues;
  }
  const matches = matchRubricScores(g, a);
  if (!matches || matches.some(({score, max}) => score.max !== max || score.points > max)) {
    add(path + '/rubricScores','rubric_criterion','Tiêu chí hoặc số điểm không khớp rubric.');
    return issues;
  }
  const points = matches.reduce((total, {score}) => total + score.points, 0);
  const max = matches.reduce((total, match) => total + match.max, 0);
  if (!max || Math.abs(points / max - g.score) > 0.001 ||
      (g.result === 'correct' && (g.score !== 1 || points !== max)) ||
      (g.result === 'incorrect' && (g.score !== 0 || points !== 0)) ||
      (g.result === 'partial' && (g.score <= 0 || g.score >= 1 || points <= 0 || points >= max)))
    add(path,'rubric_score','Kết quả phải nhất quán với điểm rubric.');
  return issues;
}
