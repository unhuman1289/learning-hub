import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasReaderAnswer } from '../lib/lesson-v2/answer.ts';

test('reader progress counts present work, including only eligible persisted photos', () => {
  const long = { input: 'long', attachment: 'optional' };
  const draft = { answer: ' ', attachmentIds: ['photo'] };
  assert.equal(hasReaderAnswer(long, draft, []), false);
  assert.equal(hasReaderAnswer(long, draft, ['photo']), true);
  assert.equal(hasReaderAnswer(long, { answer: 'Eigener Text' }, []), true);
  assert.equal(hasReaderAnswer(long, { answer: '' }, ['photo']), false);
  assert.equal(hasReaderAnswer({ ...long, attachment: 'none' }, draft, ['photo']), false);
  assert.equal(hasReaderAnswer({ ...long, flag: 'item_void' }, draft, ['photo']), false);
  assert.equal(hasReaderAnswer({ ...long, revealed: { solutionSeen: true } }), false);
  const code = { input: 'code', attachment: 'none', starter: '# Starter' };
  assert.equal(hasReaderAnswer(code, { answer: code.starter }), false);
  assert.equal(hasReaderAnswer(code, { answer: code.starter + '\nprint(1)' }), true);
  assert.equal(hasReaderAnswer({ input: 'choice', attachment: 'none' }, { answer: '[]' }), false);
});
