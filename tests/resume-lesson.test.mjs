import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextActions } from '../app/hub/next-action.ts';
import { lessonDraftKey, writeOfflineDraft } from '../app/hub/lesson-v2/offline-draft.ts';
import { lessonPositions, readLessonPosition, readLessonWorkPosition, saveLessonPosition } from '../app/hub/lesson/position.ts';

function storage(t) {
  const entries = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, 'localStorage', previous) : delete globalThis.localStorage);
  return entries;
}

const correction = { id: 'correction', lessonId: 'correction', subjectId: 'book', category: 'correction' };
const review = { id: 'due:book', lessonId: null, subjectId: 'book', category: 'review' };
const unfinished = { id: 'unfinished', lessonId: 'unfinished', subjectId: 'book', category: 'unfinished', hasWork: true };
const fresh = { id: 'new', lessonId: 'new', subjectId: 'book', category: 'new' };
const items = [fresh, unfinished, review, correction];

test('a real draft or pending intent outranks correction, review and historical work', t => {
  const entries = storage(t);
  const pick = (rows = items, learner = null, memory = {}) => nextActions(rows, 'owner', learner, memory).get('book');
  assert.deepEqual(pick().route, { view: 'lesson', id: 'correction', correction: true });
  assert.deepEqual(pick(items.slice(0, -1)).route, { view: 'lesson', id: 'unfinished', correction: undefined });
  assert.equal(pick([review]).label, 'Xem kỹ năng cần ôn');
  const key = lessonDraftKey('owner', 'new');
  assert.equal(pick(items, null, { [key]: JSON.stringify({ answers: { a: { answer: '[]' } } }) }).item, correction);
  assert.equal(pick(items, null, { [key]: JSON.stringify({ answers: { a: { answer: 'Nháp' } } }) }).item, fresh);
  assert.equal(pick([fresh, { ...unfinished, hasDraft: true }, correction]).item.id, 'unfinished');
  writeOfflineDraft(key + ':submission', JSON.stringify({ clientSubmissionId: 'test-submit', draftRevision: 3 }));
  assert.equal(pick().item, fresh);
  assert.equal(pick(items, 'other').item, correction);
  assert.equal(nextActions(items, 'other-owner', null, {}).get('book').item, correction);
  assert.equal(pick(items.filter(item => item !== fresh)).item, correction);
  const storedKey = 'lh:lesson-draft:' + key + ':submission';
  entries.set(storedKey, JSON.stringify({ expiresAt: 1, draft: entries.get(storedKey) }));
  assert.equal(pick().item, correction);
  assert.equal(entries.has(storedKey), true);
});

test('positions survive ordering changes but require a valid question and the same scope', t => {
  const entries = storage(t);
  const positions = lessonPositions([{ id: 'a' }, { id: 'b' }]);
  saveLessonPosition('owner', null, 'lesson', positions[2]);
  assert.equal(readLessonPosition('owner', null, 'lesson', positions), 2);
  assert.equal(readLessonPosition('owner', null, 'lesson', lessonPositions([{ id: 'b' }, { id: 'a' }])), 1);
  assert.equal(readLessonPosition('owner', null, 'lesson', lessonPositions([{ id: 'a' }])), undefined);
  assert.equal(readLessonPosition('owner', 'other', 'lesson', positions), undefined);
  assert.equal(readLessonPosition('other', null, 'lesson', positions), undefined);
  assert.equal(readLessonPosition('owner', null, 'other', positions), undefined);
  assert.equal(readLessonPosition('owner', null, 'lesson', positions, true), undefined);
  saveLessonPosition('owner', null, 'lesson', positions[2], true);
  assert.equal(readLessonPosition('owner', null, 'lesson', positions, true), 2);
  const [key] = entries.keys();
  entries.set(key, JSON.stringify({ position: positions[2], expiresAt: 1 }));
  assert.equal(readLessonPosition('owner', null, 'lesson', positions), undefined);
});

test('summary re-entry remembers the last work and scroll in the same profile', t => {
  storage(t);
  const positions = lessonPositions([{ id: 'a' }, { id: 'b' }]);
  saveLessonPosition('owner', null, 'lesson', 'summary', false, { position: 'item:b', scrollY: 184 });
  assert.equal(readLessonPosition('owner', null, 'lesson', positions), 3);
  assert.deepEqual(readLessonWorkPosition('owner', null, 'lesson', positions), { number: 2, scrollY: 184 });
  assert.equal(readLessonWorkPosition('owner', 'other', 'lesson', positions), undefined);
  assert.equal(readLessonWorkPosition('owner', null, 'lesson', lessonPositions([{ id: 'a' }])), undefined);
});

test('cleared gap drafts leave the correction first in memory and browser storage', t => {
  storage(t);
  const key = lessonDraftKey('owner', fresh.lessonId);
  const draft = (answer, attachmentIds) => JSON.stringify({ answers: { i1: { answer, attachmentIds } } });
  const pick = (memory = {}) => nextActions(items, 'owner', null, memory).get('book');
  for (const answer of ['["",""]', '["  ",""]']) {
    assert.equal(pick({ [key]: draft(answer) }).item, correction);
    writeOfflineDraft(key, draft(answer));
    assert.equal(pick().label, 'Sửa bài');
  }
  assert.equal(pick({ [key]: draft('["","Berlin"]') }).item, fresh);
  assert.equal(pick({ [key]: draft('["",""]', ['img_fixture']) }).item, fresh);
});
