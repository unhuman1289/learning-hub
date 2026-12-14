import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transferPilotCases } from '../lib/ai-jobs/transfer-pilot-cases.ts';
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
