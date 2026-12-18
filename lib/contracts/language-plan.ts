import { z } from 'zod/v4';
import { audioLanguage, authoredLessonPackageV3 } from './lesson-package-v3.ts';
import { lessonSource } from './lesson-items.ts';

export const languageJourneyCapability = 'language-journey-v1';
export const languagePlanCapability = 'language-plan-v1';
export const languageScenarioCapability = 'language-scenario-v1';

export const languageSkill = z.enum(['read','write','listen','speak']);
export const languageReaderSkill = languageSkill.exclude(['speak']);
export type LanguageSkill = z.infer<typeof languageSkill>;

export const speakingLocale = z.enum(['de-DE','zh-CN']);

// One Speak kind with two modes. Rows saved before modes existed are role-play.
export const speakingMode = z.enum(['roleplay','discussion']);
const plannerSpeakingScenario = z.strictObject({
  locale: speakingLocale,
  mode: speakingMode.optional(),
  assessmentVersion: z.literal(1).optional(),
  title: z.string().trim().min(1).max(120),
  situation: z.string().trim().min(1).max(500),
  learnerRole: z.string().trim().min(1).max(140),
  partnerRole: z.string().trim().min(1).max(140),
  goal: z.string().trim().min(1).max(300),
  criteria: z.array(z.string().trim().min(1).max(160)).min(2).max(5),
  maxSeconds: z.literal(300),
});

// Stored scenarios keep the existing completion marker. Only the server issues rubric revisions.
export const speakingScenario = plannerSpeakingScenario.extend({rubricVersion:z.literal(2).optional()});

const legacyLanguagePlanContext = z.strictObject({
  protocol: z.literal(1),
  subjectId: z.string(),
  targetLanguage: z.string().min(2).max(35),
  cutoff: z.string().datetime(),
  maxMinutes: z.number().int().min(0).max(45),
  listeningLocale: audioLanguage.nullable(),
  speakingLocale: speakingLocale.nullable(),
  recallTarget: z.strictObject({ lane: languageReaderSkill, skillId: z.string().min(1) }).optional(),
  readingSources: z.array(lessonSource.extend({id:z.string()})).max(6),
  lanes: z.array(z.strictObject({
    skill: languageSkill,
    latestAssignmentId: z.string().nullable(),
    available: z.boolean(),
    reason: z.enum(['eligible','prior_incomplete','assigned_today','initial_incomplete','no_source','audio_unavailable','call_unavailable']),
  })).length(4),
});

const legacyLanguagePlanResult = z.strictObject({
  protocol: z.literal(1),
  subjectId: z.string(),
  expectedRevision: z.number().int().min(0),
  assignments: z.array(z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('reader'), skill: languageReaderSkill, lesson: authoredLessonPackageV3, sourceIds:z.array(z.string()).min(1).max(6).optional(),
      recallItemId: z.string().regex(/^i\d{1,2}$/).optional() }),
    z.strictObject({ type: z.literal('call'), skill: z.literal('speak'), scenario: plannerSpeakingScenario }),
  ])).max(4),
  reason: z.string().trim().max(500),
});

export const journeyScenario = z.strictObject({
  title: z.string().trim().min(1).max(120),
  situation: z.string().trim().min(1).max(500),
  goal: z.string().trim().min(1).max(300),
});

export const languageJourneyContext = legacyLanguagePlanContext.extend({
  protocol: z.literal(2),
  priority: languageReaderSkill.nullable(),
  speakingTopic: plannerSpeakingScenario.nullable(),
  coverage: z.array(z.strictObject({
    skill: languageSkill,
    opportunities: z.number().int().nonnegative(),
    offered: z.number().int().nonnegative(),
    independent: z.number().int().nonnegative(),
    supported: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    unavailable: z.number().int().nonnegative(),
    deferred: z.number().int().nonnegative(),
    lastOffered: z.string().nullable(),
  })).length(4),
});

const [readerStep, callStep] = legacyLanguagePlanResult.shape.assignments.element.options;
export const languageJourneyResult = legacyLanguagePlanResult.extend({
  protocol: z.literal(2),
  scenario: journeyScenario.nullable(),
  assignments: z.array(z.discriminatedUnion('type', [
    readerStep.extend({ label: z.string().trim().min(1).max(120), anchor: z.string().trim().min(3).max(100) }),
    callStep.extend({ label: z.string().trim().min(1).max(120) }),
  ])).max(3),
});

export const languagePlanContext = z.discriminatedUnion('protocol', [legacyLanguagePlanContext, languageJourneyContext]);
export const languagePlanResult = z.discriminatedUnion('protocol', [legacyLanguagePlanResult, languageJourneyResult]);

export type LanguagePlanContext = z.infer<typeof languagePlanContext>;
export type LanguagePlanResult = z.infer<typeof languagePlanResult>;
