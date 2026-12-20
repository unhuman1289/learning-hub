import { z } from 'zod';
import type { DailyListeningBasis, DailyListeningPin } from '../ai-jobs/daily-listen-authority.ts';
import type { GoalAssignmentMetadata } from '../contracts/goal-assignment.ts';
import { legacyAudioSpec, type AudioSpec } from '../contracts/lesson-package-v3.ts';
import { sha256Hex } from '../hash.ts';
import { goalListenBank, type GoalListenBankEntry, type GoalListenLocale } from './goal-listen-bank.ts';
import { OPENAI_REALTIME_SPEECH_MODEL } from './openai-voices.ts';

export const goalListenCapability = 'goal-listen-v1';

export type GoalListenDiagnostic = 'goal_listen_child_allowlisted';

const voices = Object.freeze({
  f: `openai:${OPENAI_REALTIME_SPEECH_MODEL}:marin`,
  m: `openai:${OPENAI_REALTIME_SPEECH_MODEL}:cedar`,
} as const);

export type GoalListenCapability = Readonly<{
  capability: typeof goalListenCapability;
  protocol: 1;
  locale: GoalListenLocale;
  maxItems: 1;
  optional: true;
  model: typeof OPENAI_REALTIME_SPEECH_MODEL;
  voices: typeof voices;
  basis: Readonly<{ subjectRevision: number; goalHash: string; daily?:DailyListeningBasis }>;
  catalog: readonly GoalListenBankEntry[];
}>;

/** Current server-owned job, subject and learner facts, with binding presence checks. */
export type GoalListenIssuanceInput = {
  capabilities: readonly string[];
  job: {
    kind: string;
    assignmentProtocol?: number | null;
    purpose: string;
    dedupeKey?: string | null;
    learnerId: string;
    subjectId: string | null;
  };
  subject: {
    id: string;
    learnerId: string;
    status: string;
    sensitivity: string;
    ttsEnabled: boolean;
    revision: number;
    goal: string;
  };
  learner: {
    id: string;
    active: boolean;
    settings: { role: string } | null;
    hasGuardian: boolean;
  };
  /** Built-in planner opt-in. These fields grant no authority to render speech. */
  openAiEnabled?: string;
  hasOpenAiKey: boolean;
  hasUploadsBucket: boolean;
  /** Owner-configured IDs for synthetic QA or explicitly opted-in adults attested outside code. */
  learnerAllowlist?: string;
  subjectAllowlist?: string;
  bookPins?: string;
  dailyPin?: DailyListeningPin | null;
};

export function goalListenAllowlisted(ids: string | undefined, id: string): boolean {
  return id.length > 0 && (ids?.split(',').some(entry => entry.trim() === id) ?? false);
}

export function strictGoalListenLocale(goal: string): GoalListenLocale | null {
  const text = goal.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
  // A bounded intent grammar lets unknown language names fail closed, including bare names.
  const direct = /^(?:(?:tôi|em|mình) muốn )?(?:luyện(?: tập)?|học|ôn) (?:kỹ năng )?nghe(?: hiểu)? tiếng (đức|trung(?: quốc)?|hoa|quan thoại)(?: (?:[abc][12]|qua hội thoại (?:hằng|hàng) ngày|trong giao tiếp (?:hằng|hàng) ngày))?[.!]?$/u.exec(text);
  const study = /^(?:(?:tôi|em|mình) muốn )?(?:luyện(?: tập)?|học|ôn) tiếng (đức|trung(?: quốc)?|hoa|quan thoại)(?: để |, )(?:luyện (?:tập )?)?(?:kỹ năng )?nghe(?: hiểu)?[.!]?$/u.exec(text);
  const language = direct?.[1] ?? study?.[1];
  if (!language) return null;
  return language === 'đức' ? 'de-DE' : 'zh-CN';
}

const bookId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const bookPins = z.object({
  version: z.literal(1),
  books: z.array(z.object({
    learnerId: bookId, subjectId: bookId, locale: z.enum(['de-DE', 'zh-CN']),
    revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    goalHash: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).min(1).max(2),
}).strict();

/** Shared exact legacy config parser; undefined means omitted, null means rejected. */
export function parseGoalListenBookPins(config: string | undefined) {
  if (config === undefined) return undefined;
  if (config.length > 1024) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(config); } catch { return null; }
  const parsed = bookPins.safeParse(decoded);
  // All fields have whitespace-free ASCII values. Accept whitespace between tokens,
  // but reject duplicate JSON keys/escapes that JSON.parse would otherwise collapse.
  if (!parsed.success || config.replace(/[ \t\r\n]+/g, '') !== JSON.stringify(decoded) ||
      new Set(parsed.data.books.map(book => book.subjectId)).size !== parsed.data.books.length) return null;
  return parsed.data.books;
}

/** Exact server-held exception to the intent grammar, never authority to bypass any eligibility gate. */
export function resolveGoalListenLocale(config: string | undefined, current: {
  learnerId: string; subjectId: string; goal: string; revision: number; goalHash: string;
}): GoalListenLocale | null {
  const strict = strictGoalListenLocale(current.goal);
  const books = parseGoalListenBookPins(config);
  if (books === null) return null;
  const book = books?.find(book => book.subjectId === current.subjectId);
  if (!book) return strict;

  // A stale/revoked pin must not silently fall back to grammar for that book.
  if (book.learnerId !== current.learnerId || book.revision !== current.revision || book.goalHash !== current.goalHash ||
      (strict !== null && strict !== book.locale)) return null;
  return book.locale;
}

export async function goalListenIssuance(
  input: GoalListenIssuanceInput,
  onDiagnostic?: (code: GoalListenDiagnostic) => void,
): Promise<GoalListenCapability | undefined> {
  const { capabilities, job, subject, learner } = input;
  const { goal, revision } = subject;
  const configuredPair = job.learnerId === learner.id && job.subjectId === subject.id && subject.learnerId === learner.id &&
    goalListenAllowlisted(input.learnerAllowlist, learner.id) && goalListenAllowlisted(input.subjectAllowlist, subject.id);
  if (configuredPair && learner.settings?.role === 'child') onDiagnostic?.('goal_listen_child_allowlisted');

  if (!capabilities.includes('goal-assignment-v1') || !capabilities.includes(goalListenCapability) ||
      job.kind !== 'plan' || job.assignmentProtocol !== 1 ||
      (job.purpose !== 'daily' && job.purpose !== 'request') || !job.dedupeKey || job.dedupeKey.endsWith(':r1') ||
      input.openAiEnabled !== 'true' || input.hasOpenAiKey !== true || input.hasUploadsBucket !== true ||
      !configuredPair ||
      learner.active !== true || learner.settings?.role !== 'adult' || learner.hasGuardian !== false ||
      subject.status !== 'active' || subject.sensitivity !== 'normal' || subject.ttsEnabled !== true ||
      !Number.isSafeInteger(revision) || revision < 0) return undefined;

  const goalHash = await sha256Hex(JSON.stringify(goal.normalize('NFC')));
  const daily=input.dailyPin;
  const strict=daily ? strictGoalListenLocale(goal) : null;
  if (daily===null || daily && (job.purpose!=='daily' || daily.learnerId!==learner.id || daily.subjectId!==subject.id ||
      daily.goalHash!==goalHash || (strict!==null && strict!==daily.locale))) return undefined;
  const locale = daily?.locale ?? resolveGoalListenLocale(input.bookPins, {
    learnerId: learner.id, subjectId: subject.id, goal, revision, goalHash,
  });
  if (!locale) return undefined;
  return Object.freeze({
    capability: goalListenCapability,
    protocol: 1,
    locale,
    maxItems: 1,
    optional: true,
    model: OPENAI_REALTIME_SPEECH_MODEL,
    voices,
    basis: Object.freeze({ subjectRevision: revision, goalHash, ...(daily && {daily:daily.basis}) }),
    catalog: Object.freeze(goalListenBank.filter(entry => entry.audio.lang === locale)),
  });
}

/** Checks a single candidate lesson before audio schema transforms. Text-only candidates may omit listening. */
export async function validateGoalListenPlacement(
  capability: GoalListenCapability | undefined,
  items: readonly Readonly<{ id: string; audio?: unknown }>[],
  metadata: Pick<GoalAssignmentMetadata, 'steps' | 'recallItemId'> | null | undefined,
): Promise<boolean> {
  const audioItems = items.filter(item => item.audio !== undefined);
  const placements = metadata?.steps.flatMap(step => step.items) ?? [];
  const listen = placements.filter(item => item.modality === 'listen');
  if (audioItems.length === 0) return listen.length === 0;
  if (audioItems.length !== 1 || listen.length !== 1) return false;

  const [item] = audioItems;
  const [placement] = listen;
  if (!item.id || placement.id !== item.id || placement.competency !== undefined || metadata?.recallItemId === item.id ||
      items.filter(candidate => candidate.id === item.id).length !== 1 ||
      placements.filter(candidate => candidate.id === item.id).length !== 1) return false;
  return (await matchGoalListenAudio(capability, item.audio)) !== null;
}

/**
 * Pass raw item.audio before schema transforms. JSON object key order is immaterial.
 * The returned bank entry identifies the approved dialogue for stored-asset resolution.
 */
export async function matchGoalListenAudio(
  capability: GoalListenCapability | undefined,
  audio: unknown,
): Promise<GoalListenBankEntry | null> {
  if (capability?.capability !== goalListenCapability || capability.protocol !== 1 ||
      capability.model !== OPENAI_REALTIME_SPEECH_MODEL ||
      capability.voices.f !== voices.f || capability.voices.m !== voices.m) return null;
  const parsed = legacyAudioSpec.safeParse(audio);
  if (!parsed.success || parsed.data.lang !== capability.locale) return null;

  // Strict parsing above checks the wire shape. Read the original text to preserve every byte.
  const bytes = canonicalAudio(audio as AudioSpec);
  const entry = goalListenBank.find(item => item.audio.lang === capability.locale && canonicalAudio(item.audio) === bytes);
  if (!entry || !capability.catalog.some(item => item.id === entry.id && item.sha256 === entry.sha256) ||
      await sha256Hex(bytes) !== entry.sha256) return null;
  return entry;
}

function canonicalAudio(audio: Readonly<Omit<AudioSpec, 'lines'>> & { lines: readonly Readonly<AudioSpec['lines'][number]>[] }): string {
  const { lang, lines, maxPlays, rate, transcript } = audio;
  // Match the existing canonical JSON key order at both object levels.
  return JSON.stringify({ lang, lines: lines.map(({ speaker, text }) => ({ speaker, text })), maxPlays, rate, transcript });
}
