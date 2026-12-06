import assert from 'node:assert/strict';
import test from 'node:test';
import { editorKeys, newEditorKey, readEditorChoice, readOfflineDraft, readOfflineRecord, rememberEditorChoice, writeOfflineDraft, writeOfflineRecord } from '../app/hub/lesson-v2/offline-draft.ts';

test('offline lesson drafts remain isolated by key and survive the legacy expiry', context => {
  const data = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => data.get(key) ?? null,
    removeItem: key => data.delete(key),
    setItem: (key, value) => data.set(key, value),
  } });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  context.mock.method(Date, 'now', () => 1000);
  writeOfflineDraft('profile-a:lesson', 'draft');
  writeOfflineDraft('profile-a:lesson:submission', 'immutable submission');
  assert.equal(readOfflineDraft('profile-b:lesson'), undefined);
  assert.equal(readOfflineDraft('profile-a:lesson'), 'draft');
  assert.equal(readOfflineDraft('profile-a:lesson:submission'), 'immutable submission');
  writeOfflineDraft('profile-a:lesson', undefined);
  assert.equal(readOfflineDraft('profile-a:lesson'), undefined);
  Date.now.mock.mockImplementation(() => 1000 + 86400000);
  assert.equal(readOfflineDraft('profile-a:lesson:submission'), 'immutable submission');
  data.set('lh:lesson-draft:legacy', JSON.stringify({ expiresAt: 1001, draft: 'legacy work' }));
  assert.equal(readOfflineDraft('legacy'), 'legacy work');
});

test('a late acknowledgement cannot delete or replace another editor’s record', context => {
  const values = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  } });
  context.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : delete globalThis.localStorage);
  for (const key of ['v2:demo:lesson', 'v2:demo:lesson:submission']) {
    const first = writeOfflineRecord(key, 'first');
    const second = writeOfflineRecord(key, 'first');
    assert.notEqual(first.raw, second.raw);
    assert.equal(writeOfflineRecord(key, undefined, first), null);
    assert.equal(writeOfflineRecord(key, 'rebased', first), null);
    assert.equal(readOfflineRecord(key).raw, second.raw);
    assert.equal(writeOfflineRecord(key, undefined, second).raw, undefined);
    assert.equal(readOfflineRecord(key), undefined);
  }
});

test('editor drafts and pending work are discoverable within their lesson and learner only', context => {
  const install = name => {
    const values = new Map(), previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: {
      get length() { return values.size; },
      key: index => [...values.keys()][index],
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key),
    } });
    context.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  };
  install('localStorage');
  install('sessionStorage');
  const lesson = 'v2:demo-a:lesson';
  const first = newEditorKey(lesson), second = newEditorKey(lesson);
  const anotherLearner = newEditorKey('v2:demo-b:lesson');
  const anotherLesson = newEditorKey('v2:demo-a:lesson-other');
  const firstRecord = writeOfflineRecord(first, 'first draft');
  writeOfflineRecord(second + ':submission', 'second pending');
  writeOfflineRecord(anotherLearner, 'another learner');
  writeOfflineRecord(anotherLesson, 'another lesson');
  assert.deepEqual(new Set(editorKeys(lesson)), new Set([lesson, first, second]));
  rememberEditorChoice(lesson, anotherLearner);
  assert.equal(readEditorChoice(lesson), undefined);
  rememberEditorChoice(lesson, first);
  assert.equal(readEditorChoice(lesson), first);
  writeOfflineRecord(first, undefined, firstRecord);
  assert.equal(readOfflineDraft(first), undefined);
  assert.equal(readOfflineDraft(second + ':submission'), 'second pending');
});
