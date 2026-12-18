import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tsImport } from 'tsx/esm/api';
import { memoryDb } from './d1-adapter.mjs';
import { insertLessonV2, itemView, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { completeLesson, parseDraft, reveal, saveDraft, snooze } from '../lib/lesson-v2/actions.ts';
import { validateLessonPackage } from '../lib/lesson-v2/validate.ts';
import { parseSubmission, reconcileLessonSubmission, submitLesson } from '../lib/evidence/submit.ts';
import { todayFor, todayForNotebook } from '../lib/today.ts';
import { resolveLearner } from '../lib/access.ts';
import { pendingRequestHash } from '../app/hub/lesson/local-work.ts';
import { nextActions } from '../app/hub/next-action.ts';
import { notebookActions } from '../app/hub/notebook/action-adapter.ts';
import { lessonDraftKey, writeOfflineDraft } from '../app/hub/lesson-v2/offline-draft.ts';

const fixture = validateLessonPackage(JSON.parse(readFileSync(new URL('../fixtures/contracts/lesson-v2/deutsch-modalverb.json', import.meta.url), 'utf8'))).lesson;
const status = async (promise) => { try { await promise; } catch (error) { return error.status; } return 200; };

async function seeded() {
  const db = memoryDb();
  db.sqlite.prepare("INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES('sub_aaaaaaaaaaaaaaaaaaaa','ech','Deutsch','skill','active','ly','t','t')").run();
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role) VALUES('ech',45,'t','child')").run();
  db.sqlite.prepare("INSERT INTO guardians VALUES('ly','ech','vu','t')").run();
  const id = await insertLessonV2(db, { learnerId: 'ech', subjectId: 'sub_aaaaaaaaaaaaaaaaaaaa', day: '2026-10-12', lesson: fixture });
  return { db, id };
}

test('drafts save with revisions; stale saves get 409; unknown items and oversized answers are refused', async () => {
  const { db, id } = await seeded();
  assert.deepEqual(await saveDraft(db, 'ech', id, parseDraft({ revision: 0, answers: { i2: { answer: 'Lena kann heute Suppe kochen.' } } })), { revision: 1 });
  assert.equal(await status(saveDraft(db, 'ech', id, parseDraft({ revision: 0, answers: { i2: { answer: 'älter' } } }))), 409);
  await saveDraft(db, 'ech', id, parseDraft({ revision: 1, answers: { i2: { answer: 'neu' }, i5: { answer: 'Am Samstag …', attachmentIds: ['img_0123456789abcdef0123'] } } }));
  const view = await readLessonV2(db, 'ech', id);
  assert.equal(view.draftRevision, 2);
  assert.deepEqual(view.draft, { i2: { answer: 'neu' }, i5: { answer: 'Am Samstag …', attachmentIds: ['img_0123456789abcdef0123'] } });
  assert.equal(await status(saveDraft(db, 'ech', id, parseDraft({ revision: 2, answers: { i9: { answer: 'x' } } }))), 400);
  assert.equal(await status(saveDraft(db, 'vu', id, parseDraft({ revision: 2, answers: {} }))), 404);
  assert.throws(() => parseDraft({ revision: 2, answers: { i1: { answer: 'x'.repeat(8001) } } }), (e) => e.status === 400);
  assert.throws(() => parseDraft({ revision: 2, answers: { i1: { answer: 'x', attachmentIds: ['../etc'] } } }), (e) => e.status === 400);
  db.sqlite.close();
});

test('a draft write loses to completion even at the current revision, then can save after reopening', async t => {
  const { db, id } = await seeded();
  t.after(() => db.sqlite.close());
  const before = await saveDraft(db, 'ech', id, { revision: 0, answers: { i2: { answer: 'Gespeichert' } } });
  const { updated } = await readLessonV2(db, 'ech', id);
  let completed;
  const racingDb = {
    prepare(query) {
      const statement = db.prepare(query);
      if (!query.startsWith('UPDATE learning_lessons SET draft =')) return statement;
      return { bind: (...args) => ({ async run() {
        completed = await completeLesson(db, 'ech', id, true, updated, new Date('2026-10-12T10:00:00Z'));
        return statement.bind(...args).run();
      } }) };
    },
  };
  const late = { revision: before.revision, answers: { i2: { answer: 'Noch nicht gespeichert' } } };
  await assert.rejects(saveDraft(racingDb, 'ech', id, late), error => error.status === 409 && error.code === 'lesson_completed');
  const closed = await readLessonV2(db, 'ech', id);
  assert.equal(closed.updated, completed.updated);
  assert.equal(closed.completedAt, completed.completedAt);
  assert.equal(closed.draftRevision, before.revision);
  assert.equal(closed.draft.i2.answer, 'Gespeichert');
  await completeLesson(db, 'ech', id, false, closed.updated, new Date('2026-10-12T10:01:00Z'));
  assert.deepEqual(await saveDraft(db, 'ech', id, late), { revision: before.revision + 1 });
  assert.deepEqual((await readLessonV2(db, 'ech', id)).draft, late.answers);
});

test('reveal records support before returning content and never lowers it', async () => {
  const { db, id } = await seeded();
  assert.deepEqual(await reveal(db, 'ech', id, 'i3', 'hint1'), { support: 'hint1', hints: ['möchten với er/sie/es là dạng nào?'] });
  assert.deepEqual(await reveal(db, 'ech', id, 'i3', 'hint2'), { support: 'hint2', hints: ['möchten với er/sie/es là dạng nào?', 'möchte ở vị trí 2, kaufen ra cuối câu.'] });
  const solution = await reveal(db, 'ech', id, 'i3', 'solution');
  assert.equal(solution.solution, 'Paul möchte einen Kuchen kaufen.');
  assert.equal((await reveal(db, 'ech', id, 'i3', 'hint1')).support, 'solution', 'asking for hint 1 later keeps "solution"');
  assert.deepEqual(JSON.parse(db.sqlite.prepare('SELECT support FROM learning_lessons WHERE id=?').get(id).support), { i3: 'solution' });
  assert.equal(await status(reveal(db, 'ech', id, 'i1', 'hint1')), 400, 'no hints on this item');
  assert.equal(await status(reveal(db, 'ech', id, 'i2', 'hint2')), 400, 'only one hint here');
  assert.equal(await status(reveal(db, 'ech', id, 'i3', 'everything')), 400);
  assert.equal(await status(reveal(db, 'ech', id, 'i9', 'hint1')), 404);
  db.sqlite.close();
});

test('a late reveal cannot write help after the lesson closes or to a void question', async t => {
  const { db, id } = await seeded();
  t.after(() => db.sqlite.close());
  db.sqlite.prepare("UPDATE lesson_items SET flag='item_void' WHERE lesson_id=? AND item_id='i2'").run(id);
  assert.equal(await status(reveal(db, 'ech', id, 'i2', 'solution')), 404);
  const racingDb = {
    prepare(query) {
      const statement = db.prepare(query);
      if (!query.startsWith('UPDATE learning_lessons SET support=')) return statement;
      return { bind: (...args) => ({ async run() {
        db.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-10-12T10:00:00Z' WHERE id=?").run(id);
        return statement.bind(...args).run();
      } }) };
    },
  };
  await assert.rejects(reveal(racingDb, 'ech', id, 'i3', 'solution'), error => error.status === 409 && error.code === 'lesson_completed');
  assert.deepEqual(JSON.parse(db.sqlite.prepare('SELECT support FROM learning_lessons WHERE id=?').get(id).support), {});
});

test('snooze hides a lesson until the next Berlin day', async () => {
  const { db, id } = await seeded();
  assert.deepEqual(await snooze(db, 'ech', id, new Date('2026-10-12T22:30:00Z')), { snoozedUntil: '2026-10-14' }, '00:30 Berlin on the 13th → the 14th');
  assert.deepEqual(await snooze(db, 'ech', id, new Date('2026-10-12T10:00:00Z')), { snoozedUntil: '2026-10-13' });
  db.sqlite.close();
});

test('guardians read the lesson but cannot draft, reveal or snooze for the child', async () => {
  const { db, id } = await seeded();
  const req = (method = 'GET') => new Request(`https://hub.example/api/lessons/${id}?learner=ech`, { method });
  assert.equal(await resolveLearner(db, { id: 'ly' }, req(), 'read_work'), 'ech');
  for (const action of ['edit_work']) assert.equal((await resolveLearner(db, { id: 'ly' }, req('PUT'), action)).status, 404);
  assert.equal((await resolveLearner(db, { id: 'bot' }, req(), 'read_work')).status, 404);
  db.sqlite.close();
});

test('distractor error labels stay hidden until the item is graded', () => {
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/lessons/deutsch-modalverb.json', import.meta.url), 'utf8'));
  const item = fixture.items.find((candidate) => candidate.choices?.some((choice) => choice.errorLabel));
  assert(item);
  assert(!JSON.stringify(itemView(item, 'retrieval', undefined, false)).includes('errorLabel'));
  assert(JSON.stringify(itemView(item, 'retrieval', undefined, true)).includes('errorLabel'));
});


test('one request saves the draft and submits, with idempotent replay and revision checks', async () => {
  const { db, id } = await seeded();
  const input = {
    clientSubmissionId: '00000000-0000-4000-8000-000000000001',
    draftRevision: 0, itemIds: ['i2'], answers: { i2: { answer: 'Lena kann heute Suppe kochen.' } },
  };
  const bad = { ...input, answers: { ...input.answers, i99: { answer: 'other item' } } };
  assert.equal(await status(submitLesson(db, 'ech', id, parseSubmission(bad))), 400);
  assert.equal((await readLessonV2(db, 'ech', id)).draftRevision, 0);
  const first = await submitLesson(db, 'ech', id, parseSubmission(input));
  const replay = await submitLesson(db, 'ech', id, parseSubmission(input));
  assert.equal(replay.id, first.id);
  assert.equal(replay.replayed, true);
  assert.equal(first.attempts[0].answer, input.answers.i2.answer);
  const lesson = await readLessonV2(db, 'ech', id);
  assert.equal(lesson.draftRevision, 1);
  assert.deepEqual(lesson.draft, input.answers);
  await assert.rejects(submitLesson(db, 'ech', id, parseSubmission({
    ...input, clientSubmissionId: '00000000-0000-4000-8000-000000000002',
  })), error => error.status === 409 && error.code === 'revision_conflict');
  await assert.rejects(saveDraft(db, 'ech', id, { revision: 0, answers: {} }),
    error => error.status === 409 && error.code === 'revision_conflict');
  await saveDraft(db, 'ech', id, { revision: 1, answers: { i2: { answer: 'Neu' } } });
  assert.equal((await submitLesson(db, 'ech', id, parseSubmission(input))).id, first.id);
  assert.equal((await readLessonV2(db, 'ech', id)).draft.i2.answer, 'Neu');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM submissions').get().n, 1);
  db.sqlite.close();
});


test('today reads independent datasets in one concurrent round', async () => {
  const { db } = await seeded();
  const pending = [];
  const hold = read => new Promise(resolve => pending.push(() => resolve(read())));
  const counted = {
    prepare(sql) {
      return {
        bind(...args) {
          const stmt = db.prepare(sql).bind(...args);
          return { first: () => hold(() => stmt.first()), all: () => hold(() => stmt.all()) };
        },
      };
    },
  };
  const today = todayFor(counted, 'ech', new Date('2026-10-12T12:00:00Z'), 'ly');
  assert.equal(pending.length, 7);
  pending.forEach(release => release());
  assert.equal((await today).items.length, 1);
  db.sqlite.close();
});

test('desk marks only saved AI feedback for the learner and unfinished lesson', async () => {
  const { db, id } = await seeded();
  const submitted = await submitLesson(db, 'ech', id, parseSubmission({ clientSubmissionId: crypto.randomUUID(), draftRevision: 0, itemIds: ['i2'], answers: { i2: { answer: 'Test' } } }));
  const attempt = submitted.attempts[0].id;
  db.sqlite.prepare("INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at) VALUES('job_aaaaaaaaaaaaaaaaaaaa','assess','submission','on_demand','ech','2026-10-12',1,'queued','test','t','t','2099')").run();
  db.sqlite.prepare("INSERT INTO grades(id,attempt_id,grader,job_id,result,score,feedback,correction,created_at) VALUES('gr_test',?,'ai','job_aaaaaaaaaaaaaaaaaaaa','correct',1,'Tốt','','t')").run(attempt);
  db.sqlite.prepare("UPDATE attempts SET current_grade_id='gr_test',status='graded' WHERE id=?").run(attempt);
  const read = async learner => (await todayFor(db,learner,new Date('2026-10-12T12:00:00Z'),'ly')).items;
  assert.equal((await read('ech'))[0].hasFeedback,false);
  db.sqlite.prepare("UPDATE ai_jobs SET status='succeeded' WHERE id='job_aaaaaaaaaaaaaaaaaaaa'").run();
  assert.equal((await read('ech'))[0].hasFeedback,true);
  assert.equal((await read('other')).length,0);
  db.sqlite.prepare("UPDATE learning_lessons SET completed_at='2026-10-12T13:00:00Z' WHERE id=?").run(id);
  assert.equal((await read('ech')).length,0);
});

test('reconcile sees the key and draft revision in one read and performs no writes', async () => {
  const { db, id } = await seeded();
  const input = parseSubmission({ clientSubmissionId: '00000000-0000-4000-8000-000000000003',
    draftRevision: 0, answers: { i2: { answer: 'Lena kann heute Suppe kochen.' } } });
  const sql = [];
  let committed;
  const readOnly = {
    prepare(query) {
      assert.match(query.trim(), /^SELECT /i);
      sql.push(query);
      return {
        bind(...args) {
          const statement = db.prepare(query).bind(...args);
          return {
            async first() {
              // Commit immediately before the snapshot read.
              if (!committed) committed = await submitLesson(db, 'ech', id, input);
              return statement.first();
            },
            all: () => statement.all(),
          };
        },
      };
    },
  };
  const clean = await reconcileLessonSubmission(db, 'ech', id, input.clientSubmissionId);
  assert.equal(clean.submission, null);
  assert.equal(clean.draftRevision, 0);
  const saved = await reconcileLessonSubmission(readOnly, 'ech', id, input.clientSubmissionId);
  assert.match(sql[0], /draft_revision[\s\S]+client_submission_id/);
  assert.equal(saved.draftRevision, 1);
  assert.equal(saved.submission.id, committed.id);
  assert.equal(saved.submission.attempts.length, 1);
  assert.equal(saved.requestHash, await pendingRequestHash({
    clientSubmissionId: input.clientSubmissionId, draftRevision: 0,
    answers: { i2: { attachmentIds: [], answer: input.answers.i2.answer } },
  }));
  assert.notEqual(saved.requestHash, await pendingRequestHash({ ...input, answers: { i2: { answer: 'Anders' } } }));
  await saveDraft(db, 'ech', id, { revision: 1, answers: { i2: { answer: 'Neu' } } });
  const later = await reconcileLessonSubmission(readOnly, 'ech', id, input.clientSubmissionId);
  assert.equal(later.draftRevision, 2);
  assert.equal(later.draft.i2.answer, 'Neu');
  assert.equal(later.submission.id, committed.id);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM submissions').get().n, 1);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM attempts').get().n, 1);
  db.sqlite.close();
});

test('desk and notebook distinguish saved drafts, historical answers and eligible lessons', async () => {
  const { db, id } = await seeded();
  const subject = 'sub_aaaaaaaaaaaaaaaaaaaa';
  const now = new Date('2026-10-12T12:00:00Z');
  async function items() {
    const desk = (await todayFor(db, 'ech', now, 'ly')).items;
    assert.deepEqual(await todayForNotebook(db, 'ech', subject, now), desk);
    assert.deepEqual(await todayForNotebook(db, 'other', subject, now), []);
    return desk;
  }
  try {
    const answers = { i2: { answer: 'Lena kann heute Suppe kochen.' } };
    await saveDraft(db, 'ech', id, parseDraft({ revision: 0, answers }));
    const [draft] = await items();
    assert.equal(draft.hasDraft, true);
    assert.equal(draft.hasWork, false);
    await submitLesson(db, 'ech', id, parseSubmission({ clientSubmissionId: crypto.randomUUID(), draftRevision: 1, itemIds: ['i2'] }));
    const [submitted] = await items();
    assert.equal(submitted.hasDraft, false);
    assert.equal(submitted.hasWork, true);
    await saveDraft(db, 'ech', id, parseDraft({ revision: 1, answers: { i2: { answer: 'Geänderte Antwort' } } }));
    assert.equal((await items())[0].hasDraft, true);
    db.sqlite.prepare("UPDATE learning_lessons SET snoozed_until='2026-10-13' WHERE id=?").run(id);
    assert.deepEqual((await items()).filter(item => item.lessonId === id), []);
  } finally { db.sqlite.close(); }
});

test('Today counts only active due skills and keeps a single entry for an existing review', async t => {
  const { db } = await seeded();
  t.after(() => db.sqlite.close());
  const subject = 'sub_aaaaaaaaaaaaaaaaaaaa';
  const now = new Date('2026-10-12T12:00:00Z');
  const insertSkill = db.sqlite.prepare(`INSERT INTO skills
    (id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(? ,?,'ech',?, ?,?,'user','t','t')`);
  const insertState = db.sqlite.prepare(`INSERT INTO skill_states
    (skill_id,learner_id,subject_id,mastery,mastery_ceiling,dim_knowledge,dim_recognition,dim_application,
     dim_retention,attempts_total,next_review_day,evidence_hash,recompute_token,updated_at)
    VALUES(?,'ech',?,'developing','developing',0,0,1,0,1,'2026-10-12','t','t','t')`);
  for (const status of ['active', 'planned', 'retired']) {
    insertSkill.run('sk-' + status, subject, status, status, status);
    insertState.run('sk-' + status, subject);
  }
  const today = async () => {
    const items = (await todayFor(db, 'ech', now, 'ly')).items;
    assert.deepEqual(await todayForNotebook(db, 'ech', subject, now), items);
    return items;
  };
  assert.deepEqual((await today()).filter(item => item.category === 'review').map(item => item.title), ['Ôn lại 1 kỹ năng']);
  const review = await insertLessonV2(db, { learnerId: 'ech', subjectId: subject, day: '2026-10-12', lesson: { ...fixture, kind: 'review' }, now });
  await submitLesson(db, 'ech', review, parseSubmission({
    clientSubmissionId: crypto.randomUUID(), draftRevision: 0, itemIds: ['i1'],
    answers: { i1: { answer: '["a"]' } },
  }), now);
  const items = await today();
  assert.ok(items.some(item => item.lessonId === review && item.category === 'correction'));
  assert.ok(!items.some(item => item.id === 'due:' + subject));
  db.sqlite.prepare("UPDATE learning_lessons SET snoozed_until='2026-10-13' WHERE id=?").run(review);
  const snoozed = await today();
  assert.ok(!snoozed.some(item => item.lessonId === review));
  assert.deepEqual(snoozed.filter(item => item.category === 'review').map(item => item.title), ['Ôn lại 1 kỹ năng']);
});

test('desk and notebook leave a correction first when a code draft is restored to its starter', async t => {
  const { db, id } = await seeded();
  t.after(() => db.sqlite.close());
  const subject = 'sub_aaaaaaaaaaaaaaaaaaaa';
  const now = new Date('2026-10-12T12:00:00Z');
  await submitLesson(db, 'ech', id, parseSubmission({
    clientSubmissionId: crypto.randomUUID(), draftRevision: 0, itemIds: ['i1'],
    answers: { i1: { answer: '["a"]' } },
  }), now);
  const starter = '  // Your code\n';
  const codeId = await insertLessonV2(db, {
    learnerId: 'ech', subjectId: subject, day: '2026-10-12', now,
    lesson: { ...fixture, kind: 'exploration', items: fixture.items.map(item => item.id === 'i5'
      ? { ...item, input: 'code', language: 'javascript', starter } : item) },
  });
  const answers = { i5: { answer: starter } };
  await saveDraft(db, 'ech', codeId, parseDraft({ revision: 0, answers }));
  const desk = (await todayFor(db, 'ech', now, 'ly')).items;
  const book = await todayForNotebook(db, 'ech', subject, now);
  const key = lessonDraftKey('ech', codeId);
  const local = (answer, attachmentIds) => JSON.stringify({ revision: 1, answers: { i5: { answer, attachmentIds } } });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const entries = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, 'localStorage', previous) : delete globalThis.localStorage);

  const bookData = {
    subject: { id: subject, status: 'active' },
    book: { lessons: [{ id }, { id: codeId }], day: '2026-10-12' },
    today: book,
  };
  const deskPick = drafts => nextActions(desk, 'ech', null, drafts).get(subject);
  const bookSelection = drafts => notebookActions(bookData, 'ech', null, drafts, null);
  for (const pick of [deskPick, drafts => bookSelection(drafts).primary]) {
    assert.equal(book.find(item => item.lessonId === codeId).hasDraft, false);
    assert.equal(pick({ [key]: local(starter) }).item.lessonId, id);
    assert.equal(pick({ [key]: local(starter + 'return 1;') }).item.lessonId, codeId);
    assert.equal(pick({ [key]: local(starter, ['img_fixture']) }).item.lessonId, codeId);
    assert.equal(writeOfflineDraft(key, local(starter)), true);
    assert.deepEqual(pick({}).route, { view: 'lesson', id, correction: true });
  }
  const { TodayBoard } = await tsImport('../app/hub/today-board.tsx', import.meta.url);
  const { NotebookToday } = await tsImport('../app/hub/notebook/today.tsx', import.meta.url);
  const go = () => {};
  const deskMarkup = renderToStaticMarkup(createElement(TodayBoard, {
    actions: nextActions(desk, 'ech', null, {}), go, preparing: [], summaries: [], subjects: [], learner: null,
  }));
  const bookMarkup = renderToStaticMarkup(createElement(NotebookToday, {
    selection: bookSelection({}), go, learner: null, panels: { isOpen: () => false },
    subject: bookData.subject, book: bookData.book,
  }));
  for (const markup of [deskMarkup, bookMarkup]) {
    const links = [...markup.matchAll(/<a [^>]*class="[^"]*notebook-primary[^"]*"[^>]*href="([^"]+)"[^>]*>([^<]+)/g)];
    assert.deepEqual(links.map(([, href, label]) => [href, label.trim()]), [[`/?bai2=${id}&amp;xem=sua`, 'Sửa bài']]);
  }
  const submitted = await submitLesson(db, 'ech', codeId, parseSubmission({
    clientSubmissionId: crypto.randomUUID(), draftRevision: 1,
    answers: { ...answers, i1: { answer: '["a"]' } },
  }), now);
  assert.deepEqual(submitted.attempts.map(attempt => attempt.item_id), ['i1']);
});
