import { z } from 'zod/v4';
import { sha256Hex } from '../hash.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import type { PlanContext, PlanResult } from '../contracts/ai-common.ts';
import { goalListenDifficulty, goalListenEntry } from '../contracts/goal-assignment.ts';

export const mandarinFixedListenFocus = 'zh-cafe-listen-v1' as const;
export type FixedGoalListenBindings = { GOAL_MANDARIN_CAFE_SKILL_PIN?: string };
const ownerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const skillPinSchema = z.strictObject({
  version: z.literal(1), learnerId: ownerId, subjectId: ownerId,
  skillId: z.string().regex(/^sk_[A-Za-z0-9]{6,40}$/),
  skillKey: z.string().regex(/^[a-z0-9-]{1,80}$/),
  updatedAt: z.string().regex(/^[A-Za-z0-9.:+_-]{1,50}$/),
});
type SkillPin = z.infer<typeof skillPinSchema>;

/** Owner config attests that the exact skill was reviewed for Mandarin café listening comprehension. */
export function fixedMandarinSkillPin(bindings: FixedGoalListenBindings, learnerId: string, subjectId: string) {
  const raw = bindings.GOAL_MANDARIN_CAFE_SKILL_PIN;
  if (!raw || raw.length > 1024) return;
  try {
    const value = JSON.parse(raw);
    const parsed = skillPinSchema.safeParse(value);
    // Canonical tokens are whitespace-free; reject duplicate JSON fields and ambiguous encodings.
    if (parsed.success && raw.replace(/[ \t\r\n]+/g, '') === JSON.stringify(value) &&
        parsed.data.learnerId === learnerId && parsed.data.subjectId === subjectId) return parsed.data;
  } catch { /* malformed config falls closed */ }
}

export const activeFixedListeningSkillSql = `EXISTS(SELECT 1 FROM skills sk
  WHERE sk.id=? AND sk.learner_id=? AND sk.subject_id=? AND sk.key=? AND sk.updated_at=? AND sk.status='active')`;
export const fixedListeningSkillArgs = (pin: SkillPin) => [pin.skillId, pin.learnerId, pin.subjectId, pin.skillKey, pin.updatedAt];
export const fixedListeningSkillDigest = (pin: SkillPin) => sha256Hex(JSON.stringify(fixedListeningSkillArgs(pin)));

export async function verifiedFixedMandarinSkill(db: EvidenceDb, bindings: FixedGoalListenBindings, learnerId: string, subjectId: string) {
  const pin = fixedMandarinSkillPin(bindings, learnerId, subjectId);
  return pin && await db.prepare(`SELECT 1 WHERE ${activeFixedListeningSkillSql}`).bind(...fixedListeningSkillArgs(pin)).first() ? pin : undefined;
}

export const fixedGoalListenUnavailable = 'Chưa soạn được bài Nghe mẫu tiếng Trung cho sổ này. Không có bài văn bản thay thế.';

export function fixedGoalListenRequest(context: PlanContext) {
  return context.purpose === 'request' ? context.explorations?.find(request => request.focus === mandarinFixedListenFocus) : undefined;
}

/** Only the exact existing café recording has this independently authored question and rubric. */
export function fixedGoalListenResult(context: PlanContext): PlanResult | undefined {
  const request = fixedGoalListenRequest(context);
  const goal = context.goalAssignment;
  const [book] = context.subjects;
  if (!request || context.explorations.length !== 1 || context.purpose !== 'request' ||
      request.kind !== 'extra_practice' || context.subjects.length !== 1 || !book || book.subjectId !== request.subjectId ||
      book.sourceScope === 'notebook' || context.adaptive?.mode !== 'personal' || context.adaptive.stepRole ||
      goal?.listen?.entryId !== 'zh-cafe-v1' || goal.maxMinutes < 5) return;
  const entry = goalListenEntry(goal.listen);
  if (!entry || entry.audio.lang !== 'zh-CN') return;
  const [difficulty] = goalListenDifficulty(entry.audio.rate, book.limits.maxDifficulty, context.adaptive.difficulty);
  // The explicitly reviewed skill must still be active in the context. It may
  // sit below unrelated skills in the generic adaptive ordering. Never fall back.
  const skill = book.skills.find(skill => skill.status === 'active' && skill.skillId === request.fixedSkillId)?.skillId;
  if (!difficulty || !skill) return;

  const objective = 'Nghe và xác định đồ uống khách gọi và khách uống ở đâu.';
  const reason = 'Luyện bắt hai chi tiết trong hội thoại gọi đồ uống.';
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
        title: 'Nghe tiếng Trung: Gọi đồ uống ở quán', objective, output, why: reason, reasonRefs: [],
        estMinutes: 5, level: '', targetSkills: [skill], sheet: null, sections: [], diagram: null, sources: [], knowledge: [],
        stages: [{ stage: 'independent', title: 'Nghe hội thoại', itemIds: ['i1'] }],
        items: [{
          id: 'i1', activity: 'recognize', input: 'short', skills: [skill], difficulty, estMinutes: 5,
          prompt: 'Khách gọi đồ uống gì? Khách uống tại quán hay mang đi?',
          instructions: 'Nghe trước, rồi trả lời ngắn bằng tiếng Việt hoặc tiếng Trung.',
          audio: { ...entry.audio, lines: entry.audio.lines.map(line => ({ ...line })) },
          solution: 'Khách gọi một cốc trà nóng và uống tại quán.',
          rubric: [
            { criterion: 'Nhận ra đồ uống khách gọi', points: 2, skill,
              description: '2 điểm nếu xác định trà nóng (热茶 hoặc nghĩa tương đương); 1 điểm nếu chỉ xác định trà; 0 nếu sai hoặc không trả lời phần này.' },
            { criterion: 'Nhận ra khách uống tại quán', points: 1, skill,
              description: '1 điểm nếu trả lời uống tại quán (在这儿喝 hoặc nghĩa tương đương); 0 nếu nói mang đi hoặc không trả lời phần này.' },
          ],
          hints: [], attachment: 'none',
        }],
        nextTopic: 'Nghe cách hỏi thêm thông tin trong một hội thoại ngắn.',
      },
    }],
    goalAssignment: { protocol: 1, scenario: {
      protocol: 1, situation: 'Một người gọi đồ uống ở quán. Đây là hội thoại mẫu.', objective, output, sourceIds: [],
      steps: [{ id: 'listen', label: 'Nghe hội thoại', reason, items: [{ id: 'i1', skill, modality: 'listen' }] }],
    } },
    usage: { model: 'fixed-zh-cafe-listen-v1', inputTokens: 0, outputTokens: 0, ms: 0 },
  };
}
