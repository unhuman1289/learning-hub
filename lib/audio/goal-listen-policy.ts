import type { GoalAssignmentMetadata } from '../contracts/goal-assignment.ts';
import { audioSpec, type AudioSpec } from '../contracts/lesson-package-v3.ts';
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
  basis: Readonly<{ subjectRevision: number; goalHash: string }>;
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
};

function allowlisted(ids: string | undefined, id: string): boolean {
  return id.length > 0 && (ids?.split(',').some(entry => entry.trim() === id) ?? false);
}

function goalListenLocale(goal: string): GoalListenLocale | null {
  const text = goal.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
  // A bounded intent grammar lets unknown language names fail closed, including bare names.
  const direct = /^(?:(?:tôi|em|mình) muốn )?(?:luyện(?: tập)?|học|ôn) (?:kỹ năng )?nghe(?: hiểu)? tiếng (đức|trung(?: quốc)?|hoa|quan thoại)(?: (?:[abc][12]|qua hội thoại (?:hằng|hàng) ngày|trong giao tiếp (?:hằng|hàng) ngày))?[.!]?$/u.exec(text);
  const study = /^(?:(?:tôi|em|mình) muốn )?(?:luyện(?: tập)?|học|ôn) tiếng (đức|trung(?: quốc)?|hoa|quan thoại)(?: để |, )(?:luyện (?:tập )?)?(?:kỹ năng )?nghe(?: hiểu)?[.!]?$/u.exec(text);
  const language = direct?.[1] ?? study?.[1];
  if (!language) return null;
  return language === 'đức' ? 'de-DE' : 'zh-CN';
}

export async function goalListenIssuance(
  input: GoalListenIssuanceInput,
  onDiagnostic?: (code: GoalListenDiagnostic) => void,
): Promise<GoalListenCapability | undefined> {
  const { capabilities, job, subject, learner } = input;
  const { goal, revision } = subject;
  const configuredPair = job.learnerId === learner.id && job.subjectId === subject.id && subject.learnerId === learner.id &&
    allowlisted(input.learnerAllowlist, learner.id) && allowlisted(input.subjectAllowlist, subject.id);
  if (configuredPair && learner.settings?.role === 'child') onDiagnostic?.('goal_listen_child_allowlisted');

  if (!capabilities.includes('goal-assignment-v1') || !capabilities.includes(goalListenCapability) ||
      job.kind !== 'plan' || job.assignmentProtocol !== 1 ||
      (job.purpose !== 'daily' && job.purpose !== 'request') || !job.dedupeKey || job.dedupeKey.endsWith(':r1') ||
      input.openAiEnabled !== 'true' || input.hasOpenAiKey !== true || input.hasUploadsBucket !== true ||
      !configuredPair ||
      learner.active !== true || learner.settings?.role !== 'adult' || learner.hasGuardian !== false ||
      subject.status !== 'active' || subject.sensitivity !== 'normal' || subject.ttsEnabled !== true ||
      !Number.isSafeInteger(revision) || revision < 0) return undefined;

  const locale = goalListenLocale(goal);
  if (!locale) return undefined;
  const goalHash = await sha256Hex(JSON.stringify(goal.normalize('NFC')));
  return Object.freeze({
    capability: goalListenCapability,
    protocol: 1,
    locale,
    maxItems: 1,
    optional: true,
    model: OPENAI_REALTIME_SPEECH_MODEL,
    voices,
    basis: Object.freeze({ subjectRevision: revision, goalHash }),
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
  const parsed = audioSpec.safeParse(audio);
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
