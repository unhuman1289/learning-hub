import { latestAttemptSql } from '../evidence/attempt-slot.ts';
import { pendingRevisitItem } from '../lesson-v2/revisit-help.ts';

export const tutorSlotSql = (turn: string) =>
  `${turn}.after_attempt_id=coalesce((${latestAttemptSql(
    turn+'.item_id', turn+'.lesson_id', turn+'.learner_id'
  )}), '')`;

export const tutorDeliverySql = `EXISTS(
  SELECT 1 FROM learning_lessons l
  JOIN lesson_items i ON i.lesson_id=l.id AND i.learner_id=l.user_id AND i.item_id=tutor_turns.item_id
  LEFT JOIN learner_settings s ON s.user_id=l.user_id
  WHERE l.id=tutor_turns.lesson_id AND l.user_id=tutor_turns.learner_id
    AND l.completed_at IS NULL AND coalesce(s.tutor_enabled,1)=1 AND i.flag IS NOT 'item_void'
    AND ${tutorSlotSql('tutor_turns')} AND NOT EXISTS(${pendingRevisitItem}))`;
