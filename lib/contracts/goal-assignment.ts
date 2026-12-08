import { z } from 'zod/v4';
import { lessonSource } from './lesson-items.ts';
import { audioLanguage } from './lesson-package-v3.ts';

export const goalAssignmentCapability = 'goal-assignment-v1';
const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,120}$/);
const brief = (max: number) => z.string().trim().min(1).max(max);
export const goalLanguageCriteria = {
  read: 'Hiểu đúng thông tin trong ngữ liệu đích',
  write: 'Diễn đạt được ý bằng ngôn ngữ đích',
} as const;
export type GoalLanguageModality = keyof typeof goalLanguageCriteria;
const modality = z.enum(['domain', 'read', 'write', 'listen']);

export const goalAssignmentMetadata = z.strictObject({
  protocol: z.literal(1),
  situation: brief(500),
  objective: brief(300),
  output: brief(250),
  sourceIds: z.array(id).max(6),
  recallItemId: id.optional(),
  steps: z.array(z.strictObject({
    id: z.string().regex(/^[a-z0-9-]{1,32}$/),
    label: brief(100),
    reason: brief(160),
    items: z.array(z.strictObject({id, skill: id, modality, competency: z.enum(['read','write']).optional()})).min(1).max(25),
  })).min(1).max(8),
});

export const goalAssignmentContext = z.strictObject({
  protocol: z.literal(1),
  cutoffPolicy: z.enum(['completion', 'submission']),
  maxMinutes: z.number().int().min(1).max(120),
  listeningLanguages: z.array(audioLanguage).max(4),
  openedSources: z.array(lessonSource.extend({id}).strict()).max(6),
  languageOpportunities: z.array(z.enum(['read','write'])).max(2).optional(),
  practicePreference: z.array(z.strictObject({modality:z.enum(['read','write','listen']),offered:z.number().int().min(0),
    independent:z.number().int().min(0),supported:z.number().int().min(0),lastOffered:z.string().nullable()})).max(3),
  dueRecall: z.strictObject({lane:z.enum(['write','listen']),skillId:id}).optional(),
  priorEvidence: z.string().max(8000).optional(),
});

export const goalAssignmentResult = z.strictObject({ protocol: z.literal(1), scenario: goalAssignmentMetadata.nullable() });
export type GoalAssignmentMetadata = z.infer<typeof goalAssignmentMetadata>;
