import { z } from 'zod';

import { TUTOR_ANSWER_LIMIT, TUTOR_QUESTION_LIMIT } from './tutor-limits.ts';
export * from './tutor-limits.ts';

export const tutorQuestion = z.object({
  lessonId: z.string().regex(/^les_[0-9a-f]{20}$/),
  itemId: z.string().regex(/^i[0-9]{1,2}$/),
  question: z.string().trim().min(1).refine(text => !text.includes('\0') && [...text].length <= TUTOR_QUESTION_LIMIT),
}).strict();

export const tutorAnswer = z.string().trim().min(1).refine(text => !text.includes('\0') && [...text].length <= TUTOR_ANSWER_LIMIT);

export type TutorQuestion = z.infer<typeof tutorQuestion>;
export type TutorTurn = {
  id: string;
  lesson_id: string;
  item_id: string;
  question: string;
  answer: string | null;
  status: 'queued' | 'streaming' | 'answered' | 'failed' | 'blocked';
  leak_blocked: number;
  off_topic: number;
  evidence?: 'none' | 'verified' | 'uncertain' | null;
  confirmed_at?: string | null;
  confirmable?: number;
  first_token_ms: number | null;
  created_at: string;
  answered_at: string | null;
};
