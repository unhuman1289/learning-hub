import { measuredListeningAuthoring } from '../audio/listening-authoring.ts';
import { listeningUtf8Bytes, MAX_AUDIO_SPEC_BYTES } from '../audio/listening-budget.ts';
import { managedExactItemKeys, managedOpenItemKinds } from '../subjects/item-kinds.ts';
import { readExactNumericAnswer } from '../lesson-v2/numeric.ts';
import { z } from "zod/v4";
import { lessonItem, lessonPackageV2, rubricCriterion, textKey, numericKey } from "./lesson-items.ts";

function validExactUnit(unit: string) {
  const parsed = readExactNumericAnswer("1 " + unit);
  return !!parsed && 'unit' in parsed && parsed.unit === unit;
}

const text = (limit: number) => z.string().trim().min(1).max(limit);
const id = z.string().regex(/^[a-z0-9_-]{1,30}$/);
const cell = z.union([textKey, numericKey]);
const clozeKey = z.object({ type: z.literal("cloze"), blanks: z.array(textKey).min(1).max(6) }).strict();
const matchKey = z.object({ type: z.literal("match"), pairs: z.array(z.tuple([id, id])).min(2).max(8) }).strict();
const orderSequence = z.array(id).min(2).max(8);
const orderKey = z.object({
  type: z.literal("order"),
  sequence: orderSequence,
  sequences: z.array(orderSequence).min(1).max(4).optional(),
}).strict();
const labelKey = z.object({ type: z.literal("label"), labels: z.array(textKey).min(1).max(8) }).strict();
const tableKey = z.object({ type: z.literal("table"), cells: z.array(cell).min(1).max(36) }).strict();
export const structuredAnswerKey = z.discriminatedUnion("type", [clozeKey, matchKey, orderKey, labelKey, tableKey]);
export type StructuredAnswerKey = z.infer<typeof structuredAnswerKey>;

const mark = z.object({ x: z.number().min(0).max(100), y: z.number().min(0).max(100) }).strict();
const step = z.object({ id, text: text(150) }).strict();
const figureName = z.enum(["animal-cell", "plant-cell", "dna", "heart"]);
const figure = z.discriminatedUnion("type", [
  z.object({ type: z.literal("flow"), description: text(400), steps: z.array(step).min(2).max(12),
    edges: z.array(z.tuple([id, id])).max(24) }).strict(),
  z.object({ type: z.literal("cycle"), description: text(400), steps: z.array(step).min(2).max(12) }).strict(),
  z.object({ type: z.literal("labelled-image"), description: text(400), image: figureName, marks: z.array(mark).min(1).max(8) }).strict(),
  z.object({ type: z.literal("bar"), description: text(400), columns: z.array(z.object({
    label: text(80), value: z.number().nonnegative().max(1e9),
  }).strict()).min(1).max(12) }).strict(),
]);

const language = z.enum(["rust", "python", "text"]);
const knowledgeBlock = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("table"), headers: z.array(text(120)).min(1).max(6),
    rows: z.array(z.array(text(500)).min(1).max(6)).min(1).max(12) }).strict(),
  z.object({ kind: z.literal("figure"), figure }).strict(),
  z.object({ kind: z.literal("code"), language, code: text(5000),
    notes: z.array(z.object({ line: z.number().int().min(1).max(200), text: text(300) }).strict()).max(16) }).strict(),
  z.object({ kind: z.literal("steps"), steps: z.array(text(500)).min(1).max(12) }).strict(),
]);

export const audioLanguage = z.enum(["de-DE", "zh-CN", "en-US", "vi-VN"]);
export const ttsVoices = z.partialRecord(audioLanguage, z.object({
  f: text(100), m: text(100),
}).strict().refine(pair => pair.f !== pair.m));
export type TtsVoices = z.infer<typeof ttsVoices>;

const audioShape = z.object({
  lang: audioLanguage,
  lines: z.array(z.object({ speaker: z.enum(["a", "b"]), text: text(600) }).strict()).min(1).max(12),
  rate: z.literal([0.8, 0.9, 1]),
  maxPlays: z.literal([1, 2, 3]),
  transcript: z.enum(["after_answer", "never"]),
}).strict();

export const legacyListeningLimit = 600;
export const exceedsLegacyListeningLimit = (audio: {lines: readonly {text:string}[]}) =>
  audio.lines.reduce((total, line) => total + line.text.length, 0) > legacyListeningLimit;

export const legacyAudioSpec = audioShape.refine(audio => !exceedsLegacyListeningLimit(audio), {
  path: ["lines"],
  message: "Lời thoại có tối đa 600 ký tự.",
});

export const retainedListeningLines = z.array(z.object({
  speaker: z.enum(["a", "b"]),
  text: z.string().min(1).max(600).refine(value => !!value.trim(), 'Lượt thoại cần có nội dung.'),
}).strict()).min(1).max(12);

export const retainedAudioSpec = audioShape.extend({lines:retainedListeningLines}).refine(
  ({lang,lines,rate,maxPlays,transcript}) =>
    listeningUtf8Bytes(JSON.stringify({audio:{lang,lines,rate,maxPlays,transcript},variant:'f'})) <= MAX_AUDIO_SPEC_BYTES,
  {path:["lines"],message:"Thông tin lời thoại vượt giới hạn byte của lượt tải âm thanh."},
);

const authoredLongAudioSpec = audioShape.refine(
  audio => retainedAudioSpec.safeParse(audio).success,
  {path:["lines"],message:"Thông tin lời thoại vượt giới hạn byte của lượt tải âm thanh."},
);
export const audioSpec = measuredListeningAuthoring ? authoredLongAudioSpec : legacyAudioSpec;
export type AudioSpec = z.infer<typeof audioSpec>;

const storedAudioSpec = retainedAudioSpec.safeExtend({
  hashF: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  hashM: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  durationMs: z.number().int().positive().optional(),
});

function itemShape<T extends z.ZodType<AudioSpec>>(audio: T) {
  const basic = lessonItem.extend({
    audio: audio.optional(),
    estMinutes: z.number().int().min(1).max(90).optional(),
  });
  const base = basic.omit({ input: true, choices: true, key: true, rubric: true });
  return z.union([
    basic,
    base.extend({ input: z.literal("cloze"), fragments: z.array(z.string().max(500)).min(2).max(7), key: clozeKey }),
    base.extend({ input: z.literal("match"), left: z.array(step).min(2).max(8), right: z.array(step).min(2).max(8), key: matchKey }),
    base.extend({ input: z.literal("order"), steps: z.array(step).min(2).max(8), key: orderKey }),
    base.extend({ input: z.literal("label"), image: figureName, description: text(400), marks: z.array(mark).min(1).max(8), key: labelKey }),
    base.extend({ input: z.literal("table"), headers: z.array(text(120)).min(1).max(6), rowLabels: z.array(text(120)).min(1).max(6), key: tableKey }),
    base.extend({ input: z.literal("code"), language, starter: z.string().max(5000), lines: z.number().int().min(6).max(16),
      rubric: z.array(rubricCriterion).min(2).max(5) }),
  ]);
}

function permutation(actual: string[], expected: string[]) {
  return actual.length === expected.length && new Set(actual).size === actual.length
    && new Set(expected).size === expected.length && actual.every(value => expected.includes(value));
}

export const maxLessonPackageBytes = 96 * 1024;

const packageShape = lessonPackageV2.extend({
  contract: z.literal("lesson-package/3"),
  items: z.array(itemShape(audioSpec)).min(1).max(25),
  knowledge: z.array(knowledgeBlock).max(12),
  gradingMode: z.literal("whole-lesson").optional(),
  engineRevision: z.literal(2).optional(),
});

const storedShape = packageShape.extend({
  items:z.array(itemShape(storedAudioSpec)).min(1).max(25),
  listeningRevision:z.literal(1).optional(),
});

function checkPackage(lesson: z.infer<typeof storedShape>, ctx: z.RefinementCtx) {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  if (lesson.listeningRevision && (lesson.engineRevision !== 2 || !lesson.items.some(item => item.audio)))
    issue(["listeningRevision"], "Bài nghe phiên bản này cần có ngữ liệu âm thanh.");
  for (const [index,item] of lesson.items.entries()) {
    if (!item.audio) continue;
    const { hashF, hashM, durationMs } = item.audio;
    if (lesson.listeningRevision ? !hashF || !hashM || hashF === hashM || !durationMs : hashF || hashM || durationMs)
      issue(["items", index, "audio"], "Mã bản thu phải thuộc đúng phiên bản Nghe đã giao.");
  }
  if (lesson.engineRevision === 2) {
    if (lesson.gradingMode !== "whole-lesson")
      issue(["gradingMode"], "Bài cần chấm cuối lượt.");
    if (lesson.diagram || lesson.knowledge.some(block => block.kind === "figure") ||
      lesson.items.some(item => (item.audio && !lesson.listeningRevision) || item.attachment !== "none"))
      issue(["items"], "Bài chỉ dùng ngữ liệu văn bản và bảng lưu cùng bài.");
    const exact = lesson.items.filter(item => 'key' in item && item.key);
    if (!lesson.listeningRevision && (!exact.length || exact.length === lesson.items.length))
      issue(["items"], "Bài cần cả câu có đáp án xác định và câu chấm theo tiêu chí.");
    lesson.items.forEach((item, index) => {
      const key = 'key' in item ? item.key : undefined;
      const rubric = 'rubric' in item ? item.rubric : undefined;
      if (item.audio && (item.activity === "recall" || (key && key.type !== "choice")))
        issue(["items", index], "Câu nghe dùng trắc nghiệm hoặc câu mở có tiêu chí.");
      if (key?.type === "numeric") {
        const magnitude = readExactNumericAnswer(key.value);
        if (!magnitude || 'clarification' in magnitude || magnitude.unit ||
          (key.unit !== null && (!key.unit || !validExactUnit(key.unit))))
          issue(["items", index, "key"], "Đáp số cần là số hữu hạn. Ghi đơn vị riêng trong key.unit.");
      }
      if (key
        ? !managedExactItemKeys.some(([input, type]) => input === item.input && type === key.type) || !!rubric
        : !managedOpenItemKinds.some(input => input === item.input) || !rubric?.every(row => row.description?.trim())) {
        issue(["items", index], "Dùng câu chọn, đáp số ngắn hoặc câu mở nêu rõ bằng chứng cho từng tiêu chí.");
      }
    });
  } else if (lesson.gradingMode === "whole-lesson" &&
    lesson.items.some(item => !["short", "long", "code"].includes(item.input) || !("rubric" in item) || !item.rubric ||
      ("key" in item && item.key) || item.attachment === "required")) {
    issue(["items"], "Bài chấm cuối lượt dùng câu mở dạng văn bản, mỗi câu có rubric và chỉ có thể nhận ảnh tùy chọn.");
  }
  if (lesson.items.some(item => item.estMinutes !== undefined) &&
    (!lesson.items.every(item => item.estMinutes !== undefined) ||
      lesson.items.reduce((total, item) => total + (item.estMinutes ?? 0), 0) !== lesson.estMinutes)) {
    issue(["estMinutes"], "Mỗi câu cần có estMinutes và tổng số phút của các câu phải bằng estMinutes của bài.");
  }
  const ids = lesson.items.map(item => item.id);
  if (new Set(ids).size !== ids.length) issue(["items"], "Mã câu phải khác nhau.");
  for (const [i, item] of lesson.items.entries()) {
    if ("key" in item && item.key?.type === "dictation") {
      if (item.input !== "short") issue(["items", i, "input"], "Câu chính tả dùng dạng trả lời ngắn.");
      if (item.audio?.lang === "zh-CN" && !item.key.pinyin)
        issue(["items", i, "key", "pinyin"], "Câu chính tả tiếng Trung cần có pinyin số.");
    }
    let valid = true;
    switch (item.input) {
      case "cloze": valid = item.key.blanks.length === item.fragments.length - 1; break;
      case "match": valid = permutation(item.key.pairs.map(pair => pair[0]), item.left.map(option => option.id))
        && permutation(item.key.pairs.map(pair => pair[1]), item.right.map(option => option.id)); break;
      case "order": {
        const stepIds = item.steps.map(option => option.id);
        valid = [item.key.sequence, ...(item.key.sequences ?? [])].every(sequence => permutation(sequence, stepIds));
        break;
      }
      case "label": valid = item.marks.length === item.key.labels.length; break;
      case "table": valid = item.headers.length * item.rowLabels.length === item.key.cells.length; break;
    }
    if (!valid) issue(["items", i, "key"], "Đáp án phải khớp số ô hoặc các lựa chọn.");
  }
  for (const [i, block] of lesson.knowledge.entries()) {
    if (block.kind === "table" && block.rows.some(row => row.length !== block.headers.length)) issue(["knowledge", i, "rows"], "Các hàng phải khớp số cột.");
    if (block.kind === "code" && block.notes.some(note => note.line > block.code.split("\n").length)) issue(["knowledge", i, "notes"], "Số dòng nằm ngoài đoạn code.");
    if (block.kind === "figure" && block.figure.type === "flow") {
      const nodes = new Set(block.figure.steps.map(option => option.id));
      if (nodes.size !== block.figure.steps.length || block.figure.edges.some(edge => edge.some(node => !nodes.has(node)))) issue(["knowledge", i, "figure"], "Mũi tên phải nối các bước có trong sơ đồ.");
    }
  }
}

export const authoredLessonPackageV3 = packageShape.superRefine(checkPackage);
export const lessonPackageV3 = storedShape.superRefine(checkPackage);

export type LessonPackageV3 = z.infer<typeof lessonPackageV3>;
export const lessonPackage = z.union([lessonPackageV2, lessonPackageV3]);

type Item = LessonPackageV3['items'][number];
type SharedItemFields = 'choices' | 'key' | 'rubric';
type WithOptionalFields<T> = T extends Item ? T & Partial<Record<Exclude<SharedItemFields, keyof T>, never>> : never;
export type LessonItemAny = WithOptionalFields<Item>;
export type LessonPackage = z.infer<typeof lessonPackageV2> | (Omit<LessonPackageV3, 'items'> & { items: LessonItemAny[] });
