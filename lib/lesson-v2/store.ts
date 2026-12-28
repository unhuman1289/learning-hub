import { playbackWindow, type PlaybackWindow } from '../audio/playback-window.ts';
import { pendingRevisitItem } from './revisit-help.ts';
import { isReviewedRevisitPrompt } from '../ai-jobs/error-revisit-cases.ts';
import { isTransferPilot } from '../ai-jobs/transfer-pilot-cases.ts';
import { transferWitnessPrompt, witnessFields, witnessReceiptSql } from '../ai-jobs/transfer-witness.ts';
import type { WitnessFields } from './witness-answer.ts';
import { goalAssignmentMetadata } from '../contracts/goal-assignment.ts';
import { randomId, sha256Hex } from '../hash.ts';
import type { LessonAudio } from '../audio/lesson.ts';
import {cutoffFor} from '../daily-policy.ts';
import { ApiError } from '../api-error.ts';
import { exceedsLegacyListeningLimit } from '../contracts/lesson-package-v3.ts';
import type { AudioSpec, LessonItemAny, LessonPackage } from '../contracts/lesson-package-v3.ts';
import type { Db } from '../subjects/service.ts';

export type LessonSlot = 'primary' | 'review' | 'extra';
export type NewLessonV2 = {
  id?: string; learnerId: string; subjectId: string; day: string; lesson: LessonPackage;
  guardCompletion?: boolean; extraStatements?: unknown[]; reason?: string; originJobId?: string | null; now?: Date;
};

const slotFor = (kind: LessonPackage['kind']): LessonSlot => (kind === 'review' ? 'review' : kind === 'exploration' ? 'extra' : 'primary');
export const lessonVersion = (lesson: LessonPackage) => lesson.contract === 'lesson-package/3' ? '3' : '2';

/** "  Sửa câu:  Lena KANN … " and "sửa câu: lena kann …" hash the same; used to refuse repeated prompts (H5.5). */
export async function promptHash(prompt: string) {
  const normalized = prompt.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
  return sha256Hex(normalized);
}

export function newLessonId() {
  return randomId('les_');
}

/**
 * Stores a validated lesson and its items in one batch. Invariants such as "one primary lesson per
 * notebook per day" are enforced by the partial unique index; a clash answers 409.
 */
export async function insertLessonV2(db: Db & { batch(statements: unknown[]): Promise<unknown> }, input: NewLessonV2) {
  const { lesson, learnerId, subjectId, day } = input;
  if (lesson.contract === 'lesson-package/3' && lesson.engineRevision === 2)
    throw new ApiError(400, 'Bài cần được giao qua lượt soạn có phiên bản.');
  const id = input.id ?? newLessonId();
  const version = lessonVersion(lesson);
  const now = (input.now ?? new Date()).toISOString();
  const stageOf = new Map(lesson.stages.flatMap((stage) => stage.itemIds.map((itemId) => [itemId, stage.stage] as const)));
  const hashes = await Promise.all(lesson.items.map((item) => promptHash(item.prompt)));
  const statements = [
    db.prepare(`INSERT INTO learning_lessons (id, user_id, track, payload, assigned_date, completed_at, response, updated, subject_id,
        package_version, template, kind, slot, reason, reason_refs, est_minutes, origin_job_id)
      SELECT ?, ?, NULL, ?, ?, NULL, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (?=0 OR NOT EXISTS(SELECT 1 FROM learning_lessons WHERE user_id=? AND subject_id=? AND slot=? AND (completed_at IS NULL OR completed_at>=?)))
        AND (?='2' OR EXISTS(SELECT 1 FROM subjects WHERE id=? AND learner_id=? AND status='active'))`)
      .bind(id, learnerId, JSON.stringify(lesson), day, now, subjectId, version, lesson.template, lesson.kind, slotFor(lesson.kind),
        (input.reason ?? lesson.why).slice(0, 400), JSON.stringify(lesson.reasonRefs), lesson.estMinutes, input.originJobId ?? null,input.guardCompletion?1:0,learnerId,subjectId,slotFor(lesson.kind),cutoffFor(day),version,subjectId,learnerId),
    ...lesson.items.map((item, index) => db.prepare(`INSERT INTO lesson_items (lesson_id, item_id, learner_id, subject_id, stage, activity, input_kind,
        skill_ids, difficulty, auto_gradable, prompt_hash, origin, payload, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'plan', ?, ? WHERE EXISTS(SELECT 1 FROM learning_lessons WHERE id=?)`)
      .bind(id, item.id, learnerId, subjectId, stageOf.get(item.id), item.activity, item.input, JSON.stringify(item.skills), item.difficulty,
        item.key ? 1 : 0, hashes[index], JSON.stringify(item), now,id)),
    ...(input.extraStatements??[]),
  ];
  try {
    await db.batch(statements);
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw new ApiError(409, 'Sổ này đã có bài cùng loại hôm nay.');
    throw error;
  }
  const saved=await db.prepare('SELECT id FROM learning_lessons WHERE id=? AND user_id=?').bind(id,learnerId).first();
  if(!saved)throw new ApiError(409,'Bài hiện tại chưa đủ điều kiện thay thế.');
  return id;
}

/** What a learner may see of an item before revealing hints or the solution, or before it is graded. */
type PublicAudio = Omit<AudioSpec, 'lines'> & PlaybackWindow & {
  afterSubmission?: boolean;
  src?: { f: string; m: string }; durationMs?: number; bakedRate?: Partial<Record<'f' | 'm', true>>;
};
type PublicItem<T> = T extends LessonItemAny ? Omit<T, 'key' | 'hints' | 'solution' | 'explanation' | 'audio'> : never;
export type ItemView = PublicItem<LessonItemAny> & {
  audio?: PublicAudio;
  stage: string; singleChoice?: boolean; helpLocked?: boolean; witness?: WitnessFields; hintCount: number; revealed: { hints: string[]; solution?: string; explanation?: string; solutionSeen: boolean }; flag: string | null;
};
export type Support = Record<string, 'hint1' | 'hint2' | 'solution'>;

export function itemView(item: LessonItemAny & { audio?: AudioSpec & Partial<LessonAudio> }, stage: string, support: Support[string] | undefined, graded: boolean, flag: string | null = null, bakedRate?: PublicAudio['bakedRate']): ItemView {
  const { key, hints, solution, explanation, audio, ...visible } = item;
  if (!graded && isReviewedRevisitPrompt(item.prompt) && 'rubric' in visible) delete visible.rubric;
  const suffix = audio?.lines && exceedsLegacyListeningLimit(audio) ? '?original=1' : '';
  const level = graded && key?.type !== 'dictation' ? 'solution' : support;
  const shownHints = level === 'solution' ? hints : level === 'hint2' ? hints.slice(0, 2) : level === 'hint1' ? hints.slice(0, 1) : [];
  // A distractor's error label tells which choices are wrong; it is shown only once the item is graded.
  if (!graded && visible.choices) visible.choices = visible.choices.map(({ errorLabel: _label, ...choice }) => (void _label, choice));
  return {
    ...visible, stage, hintCount: hints.length, flag,
    ...(key?.type === "choice" && key.correct.length === 1 ? { singleChoice: true } : {}),
    ...(audio ? { audio: {
      ...(audio.hashF && audio.hashM ? { src: { f: '/api/audio/' + audio.hashF + suffix, m: '/api/audio/' + audio.hashM + suffix } } : {}),
      lang: audio.lang, rate: audio.rate, maxPlays: audio.maxPlays,
      durationMs: audio.durationMs, transcript: audio.transcript,
      ...(bakedRate ? { bakedRate } : {}),
    } } : {}),
    revealed: { hints: shownHints, solutionSeen: support === "solution", ...(level === 'solution' ? { solution, ...(explanation ? { explanation } : {}) } : {}) },
  };
}

type LessonRow = {
  id: string; subject_id: string; subject_title:string; payload: string; assigned_date: string; completed_at: string | null; updated: string; template: string;
  kind: string; slot: string; reason: string; est_minutes: number | null; draft: string; draft_revision: number; support: string; listen_log?: string; snoozed_until: string | null;
  notebook_sources?: number;
  assignment_metadata?: string | null;
};
type ItemRow = {
  item_id: string; stage: string; payload: string; flag: string | null;
  baked_hash_f: string | null; baked_hash_m: string | null; scoped: number;
};

// Uploads use hash-addressed AAC/WAV keys only for OpenAI. Also accept the stored
// OpenAI voice pair when the storage key predates that convention.
const bakedRateHash = (asset: 'f' | 'm') => `CASE WHEN
  ${asset}.r2_key IN ('audio/' || ${asset}.hash || '.aac', 'audio/' || ${asset}.hash || '.wav')
  OR (json_extract(CASE WHEN json_valid(${asset}.voices) THEN ${asset}.voices END, '$[0]') GLOB 'openai:*'
    AND json_extract(CASE WHEN json_valid(${asset}.voices) THEN ${asset}.voices END, '$[1]') GLOB 'openai:*')
  THEN ${asset}.hash END`;

/** The learner-facing lesson strips answer keys and unrevealed help. */
export async function readLessonV2(db: Db, learnerId: string, lessonId: string, gradedItemIds: ReadonlySet<string> = new Set(), includeAssignment = false, at = new Date()) {
  const row = await db.prepare(`SELECT l.*,s.title AS subject_title,
      EXISTS(SELECT 1 FROM ai_jobs j JOIN json_each(j.context_snapshot,'$.subjects') c
        WHERE j.id=l.origin_job_id AND j.learner_id=l.user_id
          AND json_extract(c.value,'$.subjectId')=l.subject_id AND json_extract(c.value,'$.sourceScope')='notebook') AS notebook_sources ${includeAssignment ? `,
      (SELECT a.metadata FROM goal_assignments a WHERE a.lesson_id=l.id AND a.learner_id=l.user_id
        AND a.subject_id=l.subject_id AND a.job_id=l.origin_job_id) AS assignment_metadata` : ''} FROM learning_lessons l
      JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id WHERE l.id=? AND l.user_id=? AND l.package_version IN ('2','3')`)
    .bind(lessonId, learnerId).first<LessonRow>();
  if (!row) throw new ApiError(404, 'Không tìm thấy bài.');
  const { results: items = [] } = await db.prepare(`SELECT i.item_id, i.stage, i.payload, i.flag,
      ${bakedRateHash('f')} AS baked_hash_f, ${bakedRateHash('m')} AS baked_hash_m,
      (substr(f.r2_key,1,10)='audio/les_' OR substr(m.r2_key,1,10)='audio/les_') AS scoped
    FROM lesson_items i
    LEFT JOIN audio_assets f ON f.hash=i.audio_hash_f
    LEFT JOIN audio_assets m ON m.hash=i.audio_hash_m
    WHERE i.lesson_id=? ORDER BY i.rowid`).bind(lessonId).all<ItemRow>();
  const lesson = JSON.parse(row.payload) as LessonPackage;
  const parsed = items.map(item => ({
    ...item, payload: JSON.parse(item.payload) as LessonItemAny & { audio?: AudioSpec & Partial<LessonAudio> },
  }));
  const window = parsed.some(item => item.payload.audio)
    ? await playbackWindow(db, learnerId, lessonId, at, items.some(item => !!item.scoped)) : undefined;
  // Only reviewed prompts can have receipts. Ordinary and historical lessons
  // keep their existing read path, including packages from earlier schemas.
  const revisit = lesson.items.some(item => isReviewedRevisitPrompt(item.prompt))
    ? await db.prepare(`SELECT (${pendingRevisitItem}) AS locked_item,
        json_extract(j.outcome,'$.errorRevisit.itemId') AS witness_item,
        json_extract(j.outcome,'$.errorRevisit.transferFamily') AS family,
        (${witnessReceiptSql('l', 'j', "json_extract(j.outcome,'$.errorRevisit.itemId')")}) AS witness_hash
        FROM learning_lessons l LEFT JOIN ai_jobs j ON j.id=l.origin_job_id AND j.learner_id=l.user_id
          AND j.subject_id=l.subject_id AND json_valid(j.outcome)
        WHERE l.id=? AND l.user_id=?`).bind(lessonId,learnerId)
      .first<{locked_item: string | null; witness_item: string | null; family: string | undefined; witness_hash: string | null}>()
    : null;
  const support = JSON.parse(row.support) as Support;
  const scenario = row.assignment_metadata ? goalAssignmentMetadata.safeParse(JSON.parse(row.assignment_metadata)).data : undefined;
  return {
    id: row.id, subjectId: row.subject_id, subjectTitle:row.subject_title, assignedDate: row.assigned_date, completedAt: row.completed_at, updated: row.updated,
    kind: row.kind, slot: row.slot, template: row.template, reason: row.reason, estMinutes: row.est_minutes, snoozedUntil: row.snoozed_until,
    title: lesson.title, objective: lesson.objective, why: lesson.why, level: lesson.level, sheet: lesson.sheet, sections: lesson.sections,
    diagram: lesson.diagram, output: lesson.output, sources: lesson.sources, nextTopic: lesson.nextTopic,
    ...(lesson.contract === 'lesson-package/3' ? { knowledge: lesson.knowledge } : {}),
    ...(row.notebook_sources ? {notebookSources:true as const} : {}),
    ...(scenario ? {assignment:{situation:scenario.situation,objective:scenario.objective,output:scenario.output,
      steps:scenario.steps.map(step=>({id:step.id,label:step.label,itemIds:step.items.map(item=>item.id)}))}} : {}),
    ...(revisit?.locked_item ? {tutorLocked:true as const} : {}),
    stages: lesson.stages.map((stage) => ({ stage: stage.stage, title: stage.title, itemIds: stage.itemIds })),
    items: parsed.map((item) => {
      const { payload } = item;
      const f = item.baked_hash_f && item.baked_hash_f === payload.audio?.hashF;
      const m = item.baked_hash_m && item.baked_hash_m === payload.audio?.hashM;
      const bakedRate = f || m ? { ...(f && { f: true as const }), ...(m && { m: true as const }) } : undefined;
      const locked = revisit?.locked_item === item.item_id;
      const family = revisit?.witness_hash && revisit.witness_item === item.item_id && isTransferPilot(revisit.family)
        ? revisit.family : undefined;
      const witness = family && witnessFields(family, payload.prompt);
      const view = itemView(payload, item.stage, locked ? undefined : support[item.item_id],
        !locked && gradedItemIds.has(item.item_id), item.flag, bakedRate);
      if (view.audio && window) {
        Object.assign(view.audio, window);
        if (window.unavailable) delete view.audio.src;
        else if (view.audio.src) {
          for (const voice of ['f', 'm'] as const) {
            const url = view.audio.src[voice];
            view.audio.src[voice] = url + (url.includes('?') ? '&' : '?') + 'lesson=' + encodeURIComponent(lessonId);
          }
        }
      }
      if (lesson.contract === 'lesson-package/3' && lesson.engineRevision === 2) {
        if ('rubric' in view) delete view.rubric;
        if (lesson.listeningRevision && view.audio) view.audio.afterSubmission = true;
      }
      return {...view, ...(locked ? {helpLocked:true} : {}),
        ...(family && witness ? {witness,prompt:transferWitnessPrompt(family,view.prompt)} : {})};
    }),
    draft: JSON.parse(row.draft) as Record<string, { answer: string; attachmentIds?: string[] }>,
    draftRevision: row.draft_revision,
    listen_log: JSON.parse(row.listen_log ?? "{}") as Record<string, number>,
    // Keep the capability flag for readers loaded before the whole-lesson rollout.
    wholeLesson: true,
  };
}
