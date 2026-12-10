import { dailyListeningBasis } from '../ai-jobs/daily-listen-authority.ts';
import { z } from 'zod/v4';
import { lessonSource } from './lesson-items.ts';
import { audioLanguage } from './lesson-package-v3.ts';
import { goalListenBank, type GoalListenLocale } from '../audio/goal-listen-bank.ts';
import { OPENAI_REALTIME_VOICE_PREFIX } from '../audio/openai-voices.ts';

export const goalAssignmentCapability = 'goal-assignment-v1';
const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,120}$/);
const brief = (max: number) => z.string().trim().min(1).max(max);
export const goalLanguageCriteria = {
  read: 'Hiểu đúng thông tin trong ngữ liệu đích',
  write: 'Diễn đạt được ý bằng ngôn ngữ đích',
} as const;
export type GoalLanguageModality = keyof typeof goalLanguageCriteria;
const modality = z.enum(['domain', 'read', 'write', 'listen']);
const digest = z.string().regex(/^[0-9a-f]{64}$/);

export const goalListenSnapshot = z.strictObject({
  protocol: z.literal(1),
  locale: z.enum(['de-DE', 'zh-CN']),
  maxItems: z.literal(1),
  optional: z.literal(true),
  voices: z.strictObject({
    f: z.literal(`${OPENAI_REALTIME_VOICE_PREFIX}marin`),
    m: z.literal(`${OPENAI_REALTIME_VOICE_PREFIX}cedar`),
  }),
  basis: z.strictObject({ subjectRevision: z.number().int().nonnegative(), goalHash: digest, daily: dailyListeningBasis.optional() }),
  bankVersion: z.literal(1),
  renderManifestVersion: z.literal(1),
  renderManifestSha256: digest,
  entryId: z.enum(goalListenBank.map(entry => entry.id)),
  entryDigest: digest,
  byteDigests: z.strictObject({ f: digest, m: digest }).refine(pair => pair.f !== pair.m),
}).refine(value => !!goalListenEntry(value), { path: ['entryId'], message: 'Mẫu nghe không khớp với ngân hàng đã duyệt.' });

export type GoalListenSnapshot = z.infer<typeof goalListenSnapshot>;

/** App-private input supplied by the Worker after verifying both reviewed assets. */
export type VerifiedGoalListenGrant = Readonly<{
  jobId: string;
  learnerId: string;
  subjectId: string;
  listen: GoalListenSnapshot;
}>;

export function goalListenEntry(snapshot: { locale: GoalListenLocale; entryId: string; entryDigest: string }) {
  return goalListenBank.find(entry => entry.id === snapshot.entryId && entry.audio.lang === snapshot.locale &&
    entry.sha256 === snapshot.entryDigest);
}

// Keep the reviewed rate within the existing lesson validator's difficulty bands.
export function goalListenDifficulty(rate: number, maxDifficulty = 5, adaptive?: {min:number; max:number}): readonly number[] {
  const bands = rate === 0.8 ? [1] : rate === 0.9 ? [2, 3] : [4, 5];
  return bands.filter(band => band >= (adaptive?.min ?? 1) && band <= Math.min(maxDifficulty, adaptive?.max ?? 5));
}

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
  listen: goalListenSnapshot.optional(),
  openedSources: z.array(lessonSource.extend({id}).strict()).max(6),
  languageOpportunities: z.array(z.enum(['read','write'])).max(2).optional(),
  practicePreference: z.array(z.strictObject({modality:z.enum(['read','write','listen']),offered:z.number().int().min(0),
    independent:z.number().int().min(0),supported:z.number().int().min(0),lastOffered:z.string().nullable()})).max(3),
  dueRecall: z.strictObject({lane:z.enum(['write','listen']),skillId:id}).optional(),
  priorEvidence: z.string().max(8000).optional(),
}).refine(goal => goal.listen
  ? goal.listeningLanguages.length === 1 && goal.listeningLanguages[0] === goal.listen.locale
  : goal.listeningLanguages.length === 0, { path: ['listeningLanguages'] });

export const goalAssignmentResult = z.strictObject({ protocol: z.literal(1), scenario: goalAssignmentMetadata.nullable() });
export type GoalAssignmentMetadata = z.infer<typeof goalAssignmentMetadata>;
