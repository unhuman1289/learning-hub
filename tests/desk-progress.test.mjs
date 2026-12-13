import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDeskProgress } from '../lib/desk-progress.ts';
import { completeLesson } from '../lib/lesson-v2/actions.ts';
import { recomputeSkill } from '../lib/learner-model/recompute.ts';
import { memoryDb } from './d1-adapter.mjs';

const now = new Date('2026-03-29T22:15:00Z'); // Monday in Berlin after the spring DST change.
const day = '2026-03-30';
const learner = 'desk-demo';
const other = 'desk-other';
const notebook = 'sub_11111111111111111111';
const second = 'sub_22222222222222222222';
const otherBook = 'sub_33333333333333333333';

function setup(t) {
  const db = memoryDb({ through: '0065' });
  t.after(() => db.sqlite.close());
  for (const id of [learner, other]) {
    db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner',?,'learner','active',1)")
      .run(id, id + '@example.test');
  }
  for (const [id, owner, title] of [[notebook, learner, 'Tiếng Đức'], [second, learner, 'Toán'], [otherBook, other, 'Sổ riêng']]) {
    db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at)
      VALUES(?,?,?,'skill','active',?,'t','t')`).run(id, owner, title, owner);
  }
  return db;
}

function lesson(db, id, learner, subject, assigned, completed = null) {
  db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,completed_at,updated,package_version,slot)
    VALUES(?,?,?,'{}',?,?,'t','3','extra')`).run(id, learner, subject, assigned, completed);
}

function correction(db, id, learner, subject, date, labels, status = 'graded', skillIds = [], result = 'incorrect', grader = 'ai') {
  const skills = JSON.stringify(skillIds);
  const pending = status === 'pending';
  lesson(db, id, learner, subject, date);
  db.sqlite.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,
    difficulty,auto_gradable,prompt_hash,payload,created_at)
    VALUES(?,'i1',?,?,'independent','apply','short',?,1,0,'hash','{}','t')`).run(id, learner, subject, skills);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at)
    VALUES(?,?,?,?,'hash',?,'t')`).run(id, learner, id, id, pending ? 'grading' : 'graded');
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
    answer,support,context,status,current_grade_id,day,created_at)
    VALUES(?,?,?,?,'i1',?,?,'apply',1,'private demo answer','none','lesson',?,?,?,?)`)
    .run(id, id, learner, id, subject, skills, status, pending ? null : id, date, date + "T12:00:00Z");
  if (!pending) {
    db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,errors,created_at)
      VALUES(?,?,?,?,?,'private demo feedback',?,'t')`).run(id, id, grader, result, Number(result === 'correct'), JSON.stringify(labels));
  }
}

const tag = (label, skillId, unverified = false) => ({ label, skillId, category: 'application', evidence: 'private demo evidence', unverified });

test('desk uses Berlin week assignments, saved study time and the streak through yesterday', async t => {
  const db = setup(t);
  lesson(db, 'old', learner, notebook, '2026-03-29', now.toISOString());
  lesson(db, 'done', learner, notebook, day, now.toISOString());
  correction(db, 'waiting', learner, second, day, [], 'pending');
  await completeLesson(db, learner, 'waiting', true, 't', now);
  db.sqlite.prepare("UPDATE subjects SET status='paused' WHERE id=?").run(second);
  lesson(db, 'future', learner, notebook, '2026-03-31');
  lesson(db, 'other', other, otherBook, day, now.toISOString());
  const record = db.sqlite.prepare("INSERT INTO study_time(user_id,day,track,seconds,updated) VALUES(?,?,?,?,'t')");
  record.run(learner, '2026-03-28', notebook, 600);
  record.run(learner, '2026-03-29', notebook, 120);
  record.run(learner, day, notebook, 119);
  record.run(other, day, otherBook, 900);
  const progress = await readDeskProgress(db, learner, learner, now);
  assert.deepEqual(progress.study, { day, targetMinutes: 45, seconds: { [notebook]: 119 } });
  assert.deepEqual(progress.desk.week, { assigned: 2, completed: 2, waiting: 1 });
  assert.deepEqual(progress.desk.rhythm.days.map(row => row.date), [
    '2026-03-30', '2026-03-31', '2026-04-01', '2026-04-02', '2026-04-03', '2026-04-04', '2026-04-05',
  ]);
  assert.equal(progress.desk.rhythm.days[0].studied, false);
  assert.equal(progress.desk.rhythm.streak, 2);
  assert.equal(progress.desk.review.evidence, 'waiting');
  const empty = await readDeskProgress(db, other, other, now);
  assert.equal(empty.desk.review.evidence, 'empty');
  assert.equal(empty.desk.rhythm.streak, 1);
});

test('review keeps open or improving skills separate and combines auto grades with diagnoses', async t => {
  const db = setup(t);
  const skills = ['verb', 'phrase', 'resolved', 'suspected-a', 'suspected-b', 'old'];
  for (const id of skills) db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,?,?,'active','user','t','t')`).run(id, notebook, learner, id, id);
  const record = (id, date, tags, skillIds, status = 'graded', result = 'incorrect', grader = 'ai') =>
    correction(db, id, learner, notebook, date, tags, status, skillIds, result, grader);

  record('verb-one', '2026-03-24', [tag('Trật tự từ', 'verb'), tag('TRẬT TỰ TỪ!', 'verb')], ['verb', 'phrase'], 'graded', 'incorrect', 'auto');
  record('verb-two', '2026-03-25', [tag('Trật tự từ', 'verb')], ['verb'], 'graded', 'incorrect', 'auto');
  record('phrase-one', '2026-03-25', [tag('Trật tự từ', 'phrase')], ['phrase']);
  record('phrase-two', '2026-03-26', [tag('Trật tự từ', 'phrase'), tag('Nhãn chưa xác minh', 'phrase', true)], ['phrase']);
  record('phrase-disputed', '2026-03-27', [tag('Trật tự từ', 'phrase')], ['phrase'], 'disputed');
  for (const id of ['resolved', 'old']) {
    record(id + '-one', '2026-03-23', [tag(id, id)], [id]);
    record(id + '-two', '2026-03-24', [tag(id, id)], [id]);
  }
  record('resolved-right-one', '2026-03-27', [], ['resolved'], 'graded', 'correct');
  record('resolved-right-two', '2026-03-28', [], ['resolved'], 'graded', 'correct');
  record('suspect-a', '2026-03-25', [tag('Sai tên giống nhau', 'suspected-a')], ['suspected-a']);
  record('suspect-b', '2026-03-26', [tag('Sai tên giống nhau', 'suspected-b')], ['suspected-b']);
  record('waiting', day, [], ['verb'], 'pending');

  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    VALUES('diagnose','assess','submission','scheduled',?,?,'2026-03-27',1,'succeeded','diagnose','t','t','2099')`).run(learner, notebook);
  db.sqlite.prepare(`INSERT INTO attempt_diagnoses(id,attempt_id,job_id,learner_id,errors,created_at) VALUES(?,?,'diagnose',?,?,'t')`)
    .run('empty', 'verb-one', learner, '[]');
  db.sqlite.prepare(`INSERT INTO attempt_diagnoses(id,attempt_id,job_id,learner_id,errors,created_at) VALUES(?,?,'diagnose',?,?,'t')`)
    .run('duplicate', 'verb-two', learner, JSON.stringify([tag('Trật tự từ', 'verb')]));
  for (const id of skills) await recomputeSkill(db, learner, id, now);
  const patterns = db.sqlite.prepare("SELECT skill_id,status,confidence FROM error_patterns").all();
  assert.ok(patterns.some(row => row.skill_id === 'resolved' && row.status === 'resolved'));
  assert.equal(patterns.filter(row => row.skill_id.startsWith('suspected-') && row.confidence === 'suspected').length, 2);
  db.sqlite.prepare("UPDATE error_patterns SET status='improving' WHERE skill_id='phrase'").run();
  const { desk } = await readDeskProgress(db, learner, learner, now);
  assert.deepEqual(desk.review.issues.map(({ label, skill, notebook, count }) => ({ label, skill, notebook, count })), [
    { label: 'Trật tự từ', skill: 'phrase', notebook: 'Tiếng Đức', count: 2 },
    { label: 'Trật tự từ', skill: 'verb', notebook: 'Tiếng Đức', count: 2 },
  ]);
  assert.equal(new Set(desk.review.issues.map(issue => issue.id)).size, 2);
  assert.equal(desk.review.evidence, 'ready');
  assert.equal(desk.review.waiting, true);
  assert.equal((await readDeskProgress(db, learner, other, now)).desk.review, null);
});
