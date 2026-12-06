import { createHash } from 'node:crypto';

export const lessonId = 'les_a1000000000000000000';
export const originalKey = 'a1000000-0000-4000-8000-000000000001';
export const newerKey = 'a1000000-0000-4000-8000-000000000002';
export const answer = (text) => ({ i1: { answer: text } });
export const input = (text, clientSubmissionId = originalKey) => ({
  clientSubmissionId, draftRevision: 7, stage: null, itemIds: null, answers: answer(text),
});
export const draft = (text, revision = 7) => ({ revision, answers: answer(text) });
export const envelope = (value) => JSON.stringify({ expiresAt: 1, draft: JSON.stringify(value) });
export const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const received = (value) => ({
  id: 'subm_a1000000000000000000', stage: null, job_status: null, status: 'graded',
  created_at: '2026-10-12T10:00:00Z', replayed: true,
  attempts: [{
    id: 'att_a1000000000000000000', item_id: 'i1', answer: value.answers.i1.answer, attachmentIds: [],
    attempt_no: 1, status: 'graded', result: 'correct', support: 'none', score: 1,
  }],
});
