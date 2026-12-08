import { goalLanguageCriteria, type GoalLanguageModality } from '../contracts/goal-assignment.ts';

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
