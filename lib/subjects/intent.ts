import { z } from 'zod/v4';
import { ordinaryReplacementSql, ordinaryReplacementCallLimitSql } from '../ai-jobs/daily-timeout.ts';
import { goalDailyParentKeySql, goalKnowledgeDailySql, goalTimeoutChildSql, unmarkedGoalTimeoutChildSql } from '../ai-jobs/goal-timeout.ts';
export { legacyGermanWithoutIntent } from './language.ts';

export const notebookIntentCapability = 'notebook-intent-v2';

export const classifiedOpeningSql = (job: string, subjectCondition = '1=1') =>
  `${job}.kind='plan' AND ${job}.purpose='initial' AND EXISTS(
    SELECT 1 FROM subjects s WHERE s.id=${job}.subject_id AND s.learner_id=${job}.learner_id AND s.setup_protocol=2 AND (${subjectCondition})
  )`;

export function isClassifiedOpening(job: {kind: string; purpose: string; runner?: string | null}) {
  return job.kind === 'plan' && job.purpose === 'initial' && JSON.parse(job.runner || '{}').notebookIntentProtocol === 2;
}

export const openAiCallLimitSql = (job: string) => `CASE WHEN ${ordinaryReplacementSql(job)} THEN ${ordinaryReplacementCallLimitSql(job)}
  WHEN ${goalTimeoutChildSql(job)} THEN 1
  WHEN ${goalKnowledgeDailySql(job)} AND (${goalDailyParentKeySql(job)}) THEN 1
  WHEN ${unmarkedGoalTimeoutChildSql(job)} THEN 0
  WHEN (${job}.kind='plan' AND ${job}.purpose='initial'
  AND (${job}.assignment_protocol=1 OR json_extract(${job}.context_snapshot,'$.subjects[0].opening.protocol')=2)) THEN 1 ELSE 2 END`;

// Migration 0007's canonical Deutsch track is the only legacy language track.
export const notebookLanguageSql = (subject: string) => `CASE
  WHEN ${subject}.learning_purpose='language' THEN ${subject}.target_language
  WHEN ${subject}.learning_purpose IS NULL AND ${subject}.legacy_track='Deutsch' THEN 'de-DE'
  ELSE NULL END`;

function canonicalLanguage(tag: string) {
  try {
    const locale = new Intl.Locale(tag);
    if (locale.baseName !== locale.toString() || !locale.language || ['und', 'mul', 'zxx'].includes(locale.language))
      return null;
    return locale.baseName;
  } catch {
    return null;
  }
}

const targetLanguage = z.string().min(2).max(35)
  .refine(tag => Boolean(canonicalLanguage(tag)), 'Cần mã ngôn ngữ chuẩn, chẳng hạn de-DE hoặc zh-CN.');

export const notebookIntent = z.discriminatedUnion('purpose', [
  z.strictObject({ purpose: z.literal('knowledge'), targetLanguage: z.null() }),
  z.strictObject({ purpose: z.literal('language'), targetLanguage }),
]);

export type NotebookIntent = z.infer<typeof notebookIntent>;

export function normalizeNotebookIntent(intent: NotebookIntent): NotebookIntent {
  return intent.purpose === 'knowledge' ? intent :
    { purpose: intent.purpose, targetLanguage: canonicalLanguage(intent.targetLanguage)! };
}

const frameworksByLanguage: Record<string, string> = { de: 'de-cefr', en: 'en-cefr', zh: 'zh-hsk' };
const languageFrameworks = new Set(Object.values(frameworksByLanguage));

export function intentMatchesFramework(intent: NotebookIntent, framework: string) {
  if (intent.purpose === 'knowledge') return !languageFrameworks.has(framework);
  return framework === 'milestones' || framework === 'custom' ||
    frameworksByLanguage[new Intl.Locale(intent.targetLanguage).language] === framework;
}
