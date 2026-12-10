import { z } from 'zod/v4';
import { sha256Hex } from '../hash.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { fixedGoalListenFocus, type PlanContext, type PlanResult } from '../contracts/ai-common.ts';
import { goalListenDifficulty, goalListenEntry } from '../contracts/goal-assignment.ts';
import { notebookLanguageSql } from '../subjects/intent.ts';
import { exactSeededSkillArgs, exactSeededSkillSql, germanListeningCompetency } from '../subjects/listening-competency.ts';

export const mandarinFixedListenFocus = 'zh-cafe-listen-v1' as const;
export const germanFixedListenFocus = 'de-bakery-listen-v1' as const;
export type FixedGoalListenFocus = z.infer<typeof fixedGoalListenFocus>;
export type FixedGoalListenBindings = {
  GOAL_MANDARIN_CAFE_SKILL_PIN?: string;
  GOAL_GERMAN_BAKERY_SKILL_PIN?: string;
  GOAL_GERMAN_BAKERY_SEED_PIN?: string;
};
export const fixedGoalListenFocuses = fixedGoalListenFocus.options;

const exercises = {
  [mandarinFixedListenFocus]: {
    note: 'Bài nghe mẫu tiếng Trung',
    pin: 'GOAL_MANDARIN_CAFE_SKILL_PIN',
    entry: 'zh-cafe-v1',
    locale: 'zh-CN',
    language: 'tiếng Trung',
    objective: 'Nghe và xác định đồ uống khách gọi và khách uống ở đâu.',
    reason: 'Luyện bắt hai chi tiết trong hội thoại gọi đồ uống.',
    title: 'Nghe tiếng Trung: Gọi đồ uống ở quán',
    prompt: 'Khách gọi đồ uống gì? Khách uống tại quán hay mang đi?',
    solution: 'Khách gọi một cốc trà nóng và uống tại quán.',
    rubric: [
      { criterion: 'Nhận ra đồ uống khách gọi', points: 2,
        description: '2 điểm nếu xác định trà nóng (热茶 hoặc nghĩa tương đương); 1 điểm nếu chỉ xác định trà; 0 nếu sai hoặc không trả lời phần này.' },
      { criterion: 'Nhận ra khách uống tại quán', points: 1,
        description: '1 điểm nếu trả lời uống tại quán (在这儿喝 hoặc nghĩa tương đương); 0 nếu nói mang đi hoặc không trả lời phần này.' },
    ],
    nextTopic: 'Nghe cách hỏi thêm thông tin trong một hội thoại ngắn.',
    situation: 'Một người gọi đồ uống ở quán. Đây là hội thoại mẫu.',
  },
  [germanFixedListenFocus]: {
    note: 'Bài nghe mẫu tiếng Đức',
    pin: 'GOAL_GERMAN_BAKERY_SKILL_PIN',
    entry: 'de-bakery-v1',
    locale: 'de-DE',
    language: 'tiếng Đức',
    objective: 'Nghe để xác định số bánh khách lấy và cách thanh toán được chấp nhận.',
    reason: 'Luyện nghe số lượng và lời xác nhận trong hội thoại ở tiệm bánh.',
    title: 'Nghe tiếng Đức: Mua bánh ở tiệm',
    prompt: 'Khách lấy bao nhiêu chiếc bánh mì cuộn nguyên cám? Người bán có chấp nhận thanh toán bằng thẻ không?',
    solution: 'Khách lấy cả hai chiếc. Người bán xác nhận có thể thanh toán bằng thẻ.',
    rubric: [
      { criterion: 'Xác định số bánh khách lấy', points: 1,
        description: '1 điểm nếu trả lời hai hoặc cả hai (zwei hoặc beide). 0 điểm nếu sai hoặc bỏ trống.' },
      { criterion: 'Hiểu lời xác nhận về thanh toán bằng thẻ', points: 1,
        description: '1 điểm nếu trả lời có, người bán chấp nhận thanh toán bằng thẻ (ja hoặc nghĩa tương đương). 0 điểm nếu sai hoặc bỏ trống.' },
    ],
    nextTopic: 'Nghe cách hỏi giá trong cửa hàng.',
    situation: 'Một khách hỏi mua bánh mì ở tiệm bánh. Đây là hội thoại mẫu.',
  },
} as const;

export function fixedGoalListenFocusForNote(note: string) {
  const exact = note.normalize('NFC');
  return fixedGoalListenFocuses.find(focus => exercises[focus].note === exact);
}

const ownerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const skillPinSchema = z.strictObject({
  version: z.literal(1), learnerId: ownerId, subjectId: ownerId,
  skillId: z.string().regex(/^sk_[A-Za-z0-9]{6,40}$/),
  skillKey: z.string().regex(/^[a-z0-9-]{1,80}$/),
  updatedAt: z.string().regex(/^[A-Za-z0-9.:+_-]{1,50}$/),
});
type SkillPin = z.infer<typeof skillPinSchema> & { seeded?: true };
const seedPinSchema = skillPinSchema.pick({ version: true, learnerId: true, subjectId: true });

function scopedPin<T extends z.ZodType<{ learnerId: string; subjectId: string }>>(schema: T, raw: string | undefined, learnerId: string, subjectId: string) {
  if (!raw || raw.length > 1024) return;
  try {
    const value = JSON.parse(raw);
    const parsed = schema.safeParse(value);
    // Canonical tokens are whitespace-free; reject duplicate JSON fields and ambiguous encodings.
    if (parsed.success && raw.replace(/[ \t\r\n]+/g, '') === JSON.stringify(value) &&
        parsed.data.learnerId === learnerId && parsed.data.subjectId === subjectId) return parsed.data;
  } catch { /* malformed config falls closed */ }
}

/** Owner config attests that the exact skill was reviewed for this listening exercise. */
export function fixedListeningSkillPin(bindings: FixedGoalListenBindings, learnerId: string, subjectId: string, focus: FixedGoalListenFocus) {
  return scopedPin(skillPinSchema, bindings[exercises[focus].pin], learnerId, subjectId);
}

/** Separate authority for the canonical skill, scoped to only one German book. */
export function germanListeningSeedPin(bindings: FixedGoalListenBindings, learnerId: string, subjectId: string) {
  if (bindings.GOAL_GERMAN_BAKERY_SKILL_PIN !== undefined) return;
  return scopedPin(seedPinSchema, bindings.GOAL_GERMAN_BAKERY_SEED_PIN, learnerId, subjectId);
}

export const activeFixedListeningSkillSql = (pin: SkillPin) => `EXISTS(SELECT 1 FROM skills sk
  WHERE sk.id=? AND sk.learner_id=? AND sk.subject_id=? AND sk.key=? AND sk.updated_at=? AND sk.status='active'
  ${pin.seeded ? "AND sk.name=? AND sk.description=? AND sk.origin='user' AND sk.prerequisites='[]' AND sk.created_at=sk.updated_at" : ''})`;
export const fixedListeningSkillArgs = (pin: SkillPin) => [pin.skillId, pin.learnerId, pin.subjectId, pin.skillKey, pin.updatedAt];
export const fixedListeningSkillGuardArgs = (pin: SkillPin) =>
  [...fixedListeningSkillArgs(pin), ...(pin.seeded ? [germanListeningCompetency.name, germanListeningCompetency.description] : [])];
export const fixedListeningSkillDigest = (pin: SkillPin) => sha256Hex(JSON.stringify(fixedListeningSkillGuardArgs(pin)));

export async function verifiedFixedListeningSkill(db: EvidenceDb, bindings: FixedGoalListenBindings, learnerId: string, subjectId: string, focus: FixedGoalListenFocus): Promise<SkillPin | undefined> {
  const german = focus === germanFixedListenFocus;
  const seeded = german ? germanListeningSeedPin(bindings, learnerId, subjectId) : undefined;
  if (seeded) {
    const row = await db.prepare(`SELECT sk.id,sk.updated_at FROM skills sk JOIN subjects s ON s.id=sk.subject_id AND s.learner_id=sk.learner_id
      WHERE sk.subject_id=? AND sk.learner_id=? AND ${notebookLanguageSql('s')}='de-DE'
        AND coalesce(s.source_scope,'supplemental')='supplemental'
        AND ${exactSeededSkillSql('sk')} AND sk.created_at=sk.updated_at`)
      .bind(subjectId, learnerId, ...await exactSeededSkillArgs(subjectId, germanListeningCompetency))
      .first<{ id: string; updated_at: string }>();
    if (row) return { ...seeded, skillId: row.id, skillKey: germanListeningCompetency.key, updatedAt: row.updated_at, seeded: true };
    return;
  }
  const pin = fixedListeningSkillPin(bindings, learnerId, subjectId, focus);
  if (!pin) return;
  const declaredLocale = german ? `AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=? AND ${notebookLanguageSql('s')}='de-DE')` : '';
  return await db.prepare(`SELECT 1 WHERE ${activeFixedListeningSkillSql(pin)} ${declaredLocale}`)
    .bind(...fixedListeningSkillArgs(pin), ...(german ? [subjectId, learnerId] : [])).first() ? pin : undefined;
}

export const fixedGoalListenError = (focus: FixedGoalListenFocus) =>
  `Chưa soạn được bài Nghe mẫu ${exercises[focus].language} cho sổ này. Không có bài văn bản thay thế.`;
export const fixedGoalListenUnavailable = fixedGoalListenError(mandarinFixedListenFocus);
export const isFixedGoalListenError = (value: unknown) =>
  fixedGoalListenFocuses.some(focus => value === fixedGoalListenError(focus));

export function fixedGoalListenRequest(context: PlanContext) {
  return context.purpose === 'request' ? context.explorations?.find(request => request.focus !== undefined) : undefined;
}

/** Each question and rubric is authored for one exact bank recording. */
export function fixedGoalListenResult(context: PlanContext): PlanResult | undefined {
  const request = fixedGoalListenRequest(context);
  const goal = context.goalAssignment;
  const [book] = context.subjects;
  if (!request?.focus || context.explorations.length !== 1 ||
      request.kind !== 'extra_practice' || context.subjects.length !== 1 || !book || book.subjectId !== request.subjectId ||
      book.sourceScope === 'notebook' || context.adaptive?.mode !== 'personal' || context.adaptive.stepRole ||
      !goal?.listen || goal.maxMinutes < 5) return;
  const exercise = exercises[request.focus];
  if (goal.listen.entryId !== exercise.entry) return;
  const entry = goalListenEntry(goal.listen);
  if (!entry || entry.audio.lang !== exercise.locale) return;
  const [difficulty] = goalListenDifficulty(entry.audio.rate, book.limits.maxDifficulty, context.adaptive.difficulty);
  // The explicitly reviewed skill must still be active in the context. It may
  // sit below unrelated skills in the generic adaptive ordering. Never fall back.
  const skill = book.skills.find(skill => skill.status === 'active' && skill.skillId === request.fixedSkillId)?.skillId;
  if (!difficulty || !skill) return;

  const { objective, reason, title, prompt, solution, rubric, situation, nextTopic } = exercise;
  const output = 'Nêu hai chi tiết đã nghe; không chấm ngữ pháp hay chính tả.';
  return {
    contract: 'plan-result/1',
    contextHash: context.contextHash, summary: reason, knowledgeGaps: [],
    subjects: [{
      subjectId: book.subjectId, expectedRevision: book.revision, expectedOpenPrimaryLessonId: book.slot.openPrimaryLessonId,
      action: 'no_action', reason, progressSummary: '', primaryLesson: null, reviewSet: null,
      skillChanges: [], masteryProposals: [], requestsHandled: [],
    }],
    explorations: [{
      requestId: request.requestId, action: 'assign', subjectId: book.subjectId, sourceIds: [], reason,
      lesson: {
        contract: 'lesson-package/3', kind: 'exploration', template: 'skill', gradingMode: 'whole-lesson',
        title, objective, output, why: reason, reasonRefs: [],
        estMinutes: 5, level: '', targetSkills: [skill], sheet: null, sections: [], diagram: null, sources: [], knowledge: [],
        stages: [{ stage: 'independent', title: 'Nghe hội thoại', itemIds: ['i1'] }],
        items: [{
          id: 'i1', activity: 'recognize', input: 'short', skills: [skill], difficulty, estMinutes: 5,
          prompt,
          instructions: `Nghe trước, rồi trả lời ngắn bằng tiếng Việt hoặc ${exercise.language}.`,
          audio: { ...entry.audio, lines: entry.audio.lines.map(line => ({ ...line })) },
          solution, rubric: rubric.map(criterion => ({ ...criterion, skill })),
          hints: [], attachment: 'none',
        }],
        nextTopic,
      },
    }],
    goalAssignment: { protocol: 1, scenario: {
      protocol: 1, situation, objective, output, sourceIds: [],
      steps: [{ id: 'listen', label: 'Nghe hội thoại', reason, items: [{ id: 'i1', skill, modality: 'listen' }] }],
    } },
    usage: { model: 'fixed-' + request.focus, inputTokens: 0, outputTokens: 0, ms: 0 },
  };
}
