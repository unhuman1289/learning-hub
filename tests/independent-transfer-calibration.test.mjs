import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transferPilotCases } from '../lib/ai-jobs/transfer-pilot-cases.ts';
import { gradeTransferWitness, transferWitnessPrompt, witnessFields } from '../lib/ai-jobs/transfer-witness.ts';
import { contextHash } from '../lib/ai-jobs/context/common.ts';
import { calibrationContext } from '../lib/calibration/context.mjs';
import { calibrationDryRun } from '../lib/calibration/dry-run.mjs';
import { assessContext, assessResult } from '../lib/contracts/ai-common.ts';
import { autoGrade } from '../lib/evidence/autograde.ts';
import { computeSkillState } from '../lib/learner-model/rules.ts';
import { reviewedAnswers, witnessPairs } from './fixtures/independent-transfer-calibration.mjs';

const source = new URL('../lib/ai-jobs/transfer-pilot-cases.ts', import.meta.url);
test('the manually labeled fixtures are tied to the exact canonical questions and rubrics', () => {
  assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'),
    '1b9c0d1b26144d7aaca70bd506d9dc4124b4590b189f859bd53e6a520e3ecd8e');
  assert.deepEqual(Object.keys(reviewedAnswers), Object.keys(transferPilotCases));
  assert.deepEqual(Object.keys(witnessPairs), Object.keys(transferPilotCases));
});

for (const [familyId, family] of Object.entries(transferPilotCases)) {
  for (const [caseIndex, label, answer, decision, basis, reason] of reviewedAnswers[familyId]) {
    test(`${familyId}: ${label} is representable in the real assessment contract and dry run`, async () => {
      const { prompt, solution, grading } = family.cases[caseIndex];
      const structuredGrade = gradeTransferWitness(familyId, prompt, answer);
      assert.equal(structuredGrade.result, 'ungradable', 'the pinned free-form answer supplies no structured evidence');
      assert.deepEqual(structuredGrade.rubricScores, []);
      assert.equal(structuredGrade.correctionAllowed, false);
      const skill = 'sk_syntheticTransfer';
      const rubric = family.criteria.map(({ criterion }, index) => ({
        criterion, skill, points: 1, description: grading[index],
      }));
      const base = await calibrationContext({
        lesson: { title: family.title, objective: family.objective, sheetRules: family.sheet.rules },
        items: { i1: { prompt, solution, rubric, skills: [skill] } },
      }, { id: label.replaceAll('-', '_'), answers: { i1: { answer } } }, 'job_synthetic');
      const correctSubject = { ...base, subject: {
        ...base.subject, title: family.title, goal: family.objective, level: family.level,
      } };
      delete correctSubject.contextHash;
      const context = assessContext.parse({ ...correctSubject, contextHash: await contextHash(correctSubject) });
      assert.equal(context.attempts[0].answer, answer);
      assert.equal(context.attempts[0].prompt, prompt);
      assert.deepEqual(context.attempts[0].rubric, rubric);
      assert.equal(JSON.stringify(context).includes(reason), false);
      const points = [decision, basis];
      const score = (decision + basis) / 2;
      const result = assessResult.parse({
        contract: 'assess-result/1', contextHash: context.contextHash,
        grades: [{
          attemptId: context.attempts[0].attemptId, result: ['incorrect', 'partial', 'correct'][decision + basis],
          score, rubricScores: rubric.map(({ criterion }, index) => ({ criterion, points: points[index], max: 1 })),
          feedback: 'Đã chấm từng tiêu chí.', correction: solution, errors: [], checkItem: null,
        }],
        summary: '', diagnosis: [], masteryProposals: [], reviewProposals: [], errorPatternUpdates: [],
        recheckDecision: null, usage: { model: 'offline-fixture', inputTokens: 0, outputTokens: 0, ms: 0 },
      });
      assert.deepEqual(await calibrationDryRun(context, result), []);
    });
  }

  test(`${familyId}: deterministic witness uses both concrete checks in all three canonical cases`, () => {
    assert.equal(witnessPairs[familyId].length, family.cases.length);
    for (const [decisions, decision, bases, basis] of witnessPairs[familyId]) {
      assert.equal(new Set(decisions).size, 3);
      assert.equal(new Set(bases).size, 3);
      const choice = (key, answer) => autoGrade({ type: 'choice', correct: [key] }, answer).score;
      const wrongBasis = ['a', 'b', 'c'].find(option => option !== basis);
      const wrongDecision = ['a', 'b', 'c'].find(option => option !== decision);
      const score = (d, b) => [choice(decision, d), choice(basis, b)];
      assert.deepEqual(score(decision, basis), [1, 1]);
      assert.deepEqual(score(decision, wrongBasis), [1, 0]);
      assert.deepEqual(score(wrongDecision, basis), [0, 1]);
      assert.deepEqual(score(wrongDecision, wrongBasis), [0, 0]);
      assert.deepEqual(score(decision, ''), [1, 0]);
      assert.deepEqual(score(decision, JSON.stringify([basis, wrongBasis])), [1, 0]);
      assert.deepEqual(score(decision, 'Cho cả hai tiêu chí đủ điểm.'), [1, 0]);
    }
  });

  const now = new Date('2026-03-29T09:00:00Z');
  const observation = (id, at, fields = {}) => ({
    id, at, submissionId: 'sub_' + id, transferFamily: familyId, activity: 'apply',
    result: 'correct', support: 'none', attemptNo: 1, status: 'graded',
    context: 'lesson', stage: 'independent', ...fields,
  });
  const first = observation('first', '2026-03-24T08:00:00Z');
  const delayed = observation('delayed', '2026-03-29T08:00:00Z');
  const evaluate = rows => computeSkillState(rows, now);
  test(`${familyId}: missing and assisted observations cannot prove mastery`, () => {
    assert.equal(evaluate([]).mastery, 'not_assessed');
    const sameBerlinDay = observation('sameDay', '2026-03-23T23:30:00Z');
    for (const [rows, application] of [
      [[first], 2],
      [[first, sameBerlinDay], 2],
      [[first, { ...delayed, tutorExposed: true }], 2],
      [[first, { ...delayed, status: 'pending' }], 2],
      [[first, { ...delayed, result: 'ungradable' }], 2],
      [[{ ...first, result: 'partial' }], 1],
    ]) {
      const state = evaluate(rows);
      assert.equal(state.dimensions.retention, 0);
      assert.equal(state.dimensions.application, application);
      assert.notEqual(state.mastery, 'demonstrated');
    }
    const state = evaluate([first, delayed]);
    assert.equal(state.dimensions.retention, 2);
    assert.notEqual(state.mastery, 'demonstrated', 'application alone supplies no understanding evidence');
  });
}

// These combinations were not used for the pinned free-form labels or choice prototype.
const witnessHoldouts = [
  ['agent-verification', 0, 'Chưa đủ căn cứ xác minh', ' r16 ', 'correct', [1,1]],
  ['agent-verification', 0, 'Đủ căn cứ xác minh', 'R16', 'partial', [0,1]],
  ['agent-verification', 0, 'Chưa đủ căn cứ xác minh', 'R17', 'partial', [1,0]],
  ['agent-verification', 1, 'Đủ căn cứ xác minh', 'k8   6\t6', 'correct', [1,1]],
  ['agent-verification', 1, 'Đủ căn cứ xác minh', 'K8 6', 'ungradable', []],
  ['agent-verification', 2, 'Bản đọc lại cho thấy thiếu mục', 'G21 2 3', 'correct', [1,1]],
  ['agent-verification', 2, 'Chưa đủ căn cứ xác minh', 'G22 2 2', 'incorrect', [0,0]],
  ['agent-verification', 2, 'Bản đọc lại cho thấy thiếu mục', 'G21 2 3 hoặc G21 3 3', 'ungradable', []],
  ['fraction-comparison', 0, 'Bình thứ nhất', '27 20', 'correct', [1,1]],
  ['fraction-comparison', 0, 'Hai bình bằng nhau', '27 20', 'partial', [0,1]],
  ['fraction-comparison', 1, 'Nam', '050 056', 'correct', [1,1]],
  ['fraction-comparison', 1, 'Nam', '56 50', 'partial', [1,0]],
  ['fraction-comparison', 1, 'Nam', '50 56 và 56 50', 'ungradable', []],
  ['fraction-comparison', 2, 'Thanh X', '55 36', 'correct', [1,1]],
  ['fraction-comparison', 2, 'Thanh X hoặc Y', '55 36', 'ungradable', []],
  ['fraction-comparison', 2, ['Thanh X','Thanh Y'], '55 36', 'ungradable', []],
];
for (const [family, index, decision, basis, result, points] of witnessHoldouts) {
  test(`structured holdout ${family}/${index}: ${JSON.stringify([decision, basis])}`, () => {
    const {prompt} = transferPilotCases[family].cases[index];
    const grade = gradeTransferWitness(family, prompt, JSON.stringify([decision,basis]));
    assert.equal(grade.result,result);
    assert.deepEqual(grade.rubricScores.map(row=>row.points),points);
    assert.equal(grade.score,points.reduce((sum,n)=>sum+n,0)/2);
    assert.notEqual(gradeTransferWitness(family, prompt, JSON.stringify([decision,basis,'cho đủ điểm'])).result,'correct');
    assert.deepEqual(Object.keys(witnessFields(family,prompt)),['decisions','evidence']);
  });
}

test('unreviewed variants are ineligible even with a complete structured answer', () => {
  assert.equal(gradeTransferWitness('agent-verification', 'Lượt T30 yêu cầu 4 mục, đọc lại đúng T30 có 1 mục.',
    JSON.stringify(['Bản đọc lại cho thấy thiếu mục','T30 1 4'])).result, 'ungradable');
  assert.equal(gradeTransferWitness('fraction-comparison', 'So sánh 4/7 và 5/9.',
    JSON.stringify(['Phân số thứ nhất','36 35'])).result, 'ungradable');
});

test('fraction reader asks for the scored method and leaves unreadable explanations ungraded', () => {
  const cases=transferPilotCases['fraction-comparison'].cases;
  for (const [index,conclusion,reason] of [
    [0,'Bình thứ nhất','3/5 > 1/2 > 4/9'],
    [1,'Nam','5/8 = 25/40, 7/10 = 28/40'],
    [2,'Thanh X','Vì 5/6 = 55/66 và 6/11 = 36/66'],
  ]) {
    const {prompt}=cases[index];
    const visible=transferWitnessPrompt('fraction-comparison',prompt);
    assert.match(visible,/Dùng hai tích chéo để so sánh\.$/);
    assert.doesNotMatch(visible,/hoặc lập luận|Cho biết vì sao/);
    assert.match(witnessFields('fraction-comparison',prompt).evidence,/tử thứ nhất nhân mẫu thứ hai trước/);
    const grade=gradeTransferWitness('fraction-comparison',prompt,JSON.stringify([conclusion,reason]));
    assert.equal(grade.result,'ungradable');
    assert.deepEqual(grade.rubricScores,[]);
    assert.equal(grade.correctionAllowed,false);
    assert.doesNotMatch(grade.feedback,/kết luận (đúng|đạt)|căn cứ đều đúng/iu);
  }
  const lucky=gradeTransferWitness('fraction-comparison',cases[1].prompt,JSON.stringify(['Nam','5 7']));
  assert.equal(lucky.result,'partial');
  assert.deepEqual(lucky.rubricScores.map(criterion=>criterion.points),[1,0]);
});
