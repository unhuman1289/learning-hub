import { readWitnessAnswer, type WitnessFields } from '../lesson-v2/witness-answer.ts';
import { transferPilotCases, type TransferPilotId } from './transfer-pilot-cases.ts';

export const transferWitnessVersion = 'decision-evidence/1';

export type TransferPilotBindings = {
  ENVIRONMENT?: string; INDEPENDENT_TRANSFER_PILOT?: string; INDEPENDENT_TRANSFER_SUBJECT_ID?: string;
};
export function transferPilotEnabled(env: TransferPilotBindings | undefined, subjectId: string | null) {
  return (env?.ENVIRONMENT === 'local' || env?.ENVIRONMENT === 'staging') &&
    !!subjectId && env.INDEPENDENT_TRANSFER_PILOT === 'true' &&
    env.INDEPENDENT_TRANSFER_SUBJECT_ID === subjectId;
}

type WitnessKey = WitnessFields & {
  decision: number;
  basis: string;
  format: RegExp;
  cue: string;
};
const agentDecisions = ['Đủ căn cứ xác minh', 'Chưa đủ căn cứ xác minh', 'Bản đọc lại cho thấy thiếu mục'];
const agentId = /^[A-Z][0-9]{1,3}$/;
const agentCounts = /^[A-Z][0-9]{1,3} [0-9]{1,3} [0-9]{1,3}$/;
const products = /^[0-9]{1,3} [0-9]{1,3}$/;
const agentCountLabel = 'Mã lượt đọc lại, số mục đọc được và số mục yêu cầu, theo thứ tự, cách nhau bằng dấu cách.';
const productLabel = 'Nhập hai tích chéo theo thứ tự hai phân số xuất hiện (tử thứ nhất nhân mẫu thứ hai trước). Cách hai số bằng dấu cách.';
const keys: Record<TransferPilotId, readonly WitnessKey[]> = {
  'agent-verification': [
    {decisions: agentDecisions, decision: 1, evidence: 'Mã lượt của bản thực sự đọc lại được.', basis: 'R16',
      format: agentId, cue: 'Đọc mã trên bản mở lại rồi đối chiếu với mã của lượt được yêu cầu.'},
    {decisions: agentDecisions, decision: 0, evidence: agentCountLabel, basis: 'K8 6 6',
      format: agentCounts, cue: 'Đối chiếu cả mã lượt và số dòng của bản đọc lại với yêu cầu.'},
    {decisions: agentDecisions, decision: 2, evidence: agentCountLabel, basis: 'G21 2 3',
      format: agentCounts, cue: 'Tách số mục đọc được và số mục cần lưu. So sánh chúng sau khi đối chiếu mã lượt.'},
  ],
  'fraction-comparison': [
    {decisions: ['Bình thứ nhất', 'Bình thứ hai', 'Hai bình bằng nhau'], decision: 0, evidence: productLabel,
      basis: '27 20', format: products, cue: 'Kiểm tra phép nhân chéo theo thứ tự hai bình rồi so sánh hai tích.'},
    {decisions: ['Lan', 'Nam', 'Hai bạn đi bằng nhau'], decision: 1, evidence: productLabel,
      basis: '50 56', format: products, cue: 'Tính lại hai tích chéo theo thứ tự Lan rồi Nam trước khi chọn ai đi xa hơn.'},
    {decisions: ['Thanh X', 'Thanh Y', 'Hai thanh bằng nhau'], decision: 0, evidence: productLabel,
      basis: '55 36', format: products, cue: 'Tính lại hai tích chéo theo thứ tự X rồi Y, dùng đúng mẫu của phân số kia.'},
  ],
};

function witnessKey(family: TransferPilotId, prompt: string) {
  const index = transferPilotCases[family].cases.findIndex(entry => entry.prompt === prompt);
  return keys[family][index];
}

export function witnessFields(family: TransferPilotId, prompt: string): WitnessFields | undefined {
  const key = witnessKey(family, prompt);
  return key && { decisions: key.decisions, evidence: key.evidence };
}

export function gradeTransferWitness(family: TransferPilotId | undefined, prompt: string, answer: string) {
  const key = family && witnessKey(family, prompt);
  const fields = readWitnessAnswer(answer);
  const decision = fields?.[0];
  const basis = fields?.[1].trim().toUpperCase().replace(/\s+/gu, ' ') ?? '';
  if (!family || !key || !decision || !key.decisions.includes(decision) || !key.format.test(basis)) return {
    result: 'ungradable', score: 0, rubricScores: [], correctionAllowed: false,
    feedback: key ? 'Chưa có đủ dữ liệu để chấm câu tự làm. Hãy chọn một kết luận và điền căn cứ theo yêu cầu rồi thử lại.'
      : 'Câu trả lời này chưa được xác minh. Bạn có thể nhờ người phụ trách xem lại.',
  } as const;
  const normalizedBasis = basis.split(' ').map(value => /^\d+$/.test(value) ? String(Number(value)) : value).join(' ');
  const points = [Number(decision === key.decisions[key.decision]), Number(normalizedBasis === key.basis)];
  const score = (points[0] + points[1]) / 2;
  return {
    result: score === 1 ? 'correct' : score === 0.5 ? 'partial' : 'incorrect',
    score,
    rubricScores: transferPilotCases[family].criteria.map(({criterion}, i) => ({criterion, points: points[i], max: 1})),
    correctionAllowed: true,
    feedback: score === 1 ? 'Kết luận và căn cứ đều đúng.' : 'Thử lại. ' + key.cue,
  } as const;
}

/** The writer copies the version, item, skill and prompt hash from the same atomic save. */
export const witnessItemSql = (lesson: string, job: string, item: string) => `
  json_extract(${job}.outcome,'$.errorRevisit.status')='saved'
  AND json_extract(${job}.outcome,'$.errorRevisit.witnessVersion')='${transferWitnessVersion}'
  AND json_extract(${job}.outcome,'$.errorRevisit.lessonId')=${lesson}.id
  AND json_extract(${job}.outcome,'$.errorRevisit.itemId')=${item}.item_id
  AND json_extract(${job}.outcome,'$.errorRevisit.promptHash')=${item}.prompt_hash
  AND json_extract(${job}.outcome,'$.errorRevisit.skillId') IN (SELECT value FROM json_each(${item}.skill_ids))
  AND ${item}.stage='independent' AND ${item}.stimulus='text' AND ${item}.flag IS NULL`;

/** Match the original receipt when returning the structured fields to the reader. */
export const witnessReceiptSql = (lesson: string, job: string, itemId: string) => `SELECT r.prompt_hash
  FROM lesson_error_revisits r
  JOIN lesson_items item ON item.lesson_id=r.lesson_id AND item.item_id=r.item_id
    AND item.learner_id=r.learner_id AND item.subject_id=r.subject_id AND item.prompt_hash=r.prompt_hash
  WHERE r.lesson_id=${lesson}.id AND r.job_id=${job}.id AND r.learner_id=${lesson}.user_id
    AND r.subject_id=${lesson}.subject_id AND r.learning_day=${lesson}.assigned_date
    AND r.item_id=${itemId} AND json_extract(${job}.outcome,'$.errorRevisit.skillId')=r.skill_id
    AND ${witnessItemSql(lesson, job, 'item')}`;
