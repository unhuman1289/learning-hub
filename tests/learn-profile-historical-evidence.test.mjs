import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { independentBriefAssessmentSql } from '../lib/subjects/brief-evidence.ts';
import { memoryDb } from './d1-adapter.mjs';

const cases = [
  ['untouched', {}, 1],
  ['pre-submission, empty slot', { slot: '' }, 0],
  ['pre-submission, historical null slot', { slot: null }, 0],
  ['old delivery flag set', { delivered: 1 }, 0],
  ['reply after submission and before grade', { answered: '2026-10-10T00:01:00Z' }, 1],
  ['reply at submission', { answered: '2026-10-10T01:00:00+01:00' }, 1],
  ['delivered, missing reply time', { delivered: 1, answered: null }, 0],
  ['delivered, historical slot with missing time', { delivered: 1, answered: null, slot: null }, 0],
  ['delivered, invalid time', { delivered: 1, answered: 'invalid' }, 0],
  ['delivered, missing submission time', { delivered: 1, submitted: 'unknown' }, 0],
  ['delivered, later reply', { delivered: 1, answered: '2026-10-10T00:01:00Z' }, 1],
  ['delivered, simultaneous reply', { delivered: 1, answered: '2026-10-10T00:00:00Z' }, 1],
  ['undated delivery for another learner', { delivered: 1, answered: null, learner: 'other' }, 1],
  ['undated delivery for another item', { delivered: 1, answered: null, item: 'i2' }, 1],
  ['undated delivery for another lesson', { delivered: 1, answered: null, lesson: 'other' }, 1],
  ['undated delivery after an attempt', { delivered: 1, answered: null, slot: 'old-attempt' }, 1],
  ['undated classified none', { delivered: 1, answered: null, evidence: 'none' }, 1],
  ['no reply timestamp', { answered: null }, 1],
  ['invalid reply timestamp', { answered: 'unknown' }, 1],
  ['another attempt slot', { slot: 'old-attempt' }, 1],
  ['another learner', { learner: 'other' }, 1],
  ['another lesson', { lesson: 'other' }, 1],
  ['another item', { item: 'i2' }, 1],
  ['no saved answer', { answer: null }, 1],
  ['failed turn', { status: 'failed' }, 1],
  ['classified as unassisted', { evidence: 'none' }, 1],
];

for (const [label, turn, count] of cases) test(`Profile historical evidence: ${label}`, () => {
  const { sqlite } = memoryDb({ through: '0078' });
  try {
    sqlite.exec(`INSERT INTO user(id,name,email,role,status,updated_at) VALUES('u','Demo','demo@example.test','learner','active',1);
      INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at)
        VALUES('s','u','Demo','skill','active','u','t','t');
      INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,slot,kind,package_version)
        VALUES('l','u','s','{}','2026-10-10','t','primary','review','3'),
          ('other','u','s','{}','2026-10-10','t','extra','review','3');
      INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
        VALUES('l','i1','u','s','independent','recall','short','[]',1,1,'seed','plan','{}','t'),
          ('l','i2','u','s','independent','recall','short','[]',1,1,'seed','plan','{}','t'),
          ('other','i1','u','s','independent','recall','short','[]',1,1,'seed','plan','{}','t');
      INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at,graded_at)
        VALUES('sub','u','l','fixture','fixture','graded','2026-10-10T00:00:00.000Z','2026-10-10T00:05:00Z');
      INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
        VALUES('a','sub','u','l','i1','s','[]','recall',1,'answer','none','lesson','graded','g','2026-10-10','2026-10-10T00:03:00Z');
      INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
        VALUES('g','a','ai','correct',1,'feedback','2026-10-10T00:05:00Z');`);
    if (label !== 'untouched') {
      const { slot = '', delivered = 0, answered = '2026-10-09T23:59:59.999Z', learner = 'u',
        lesson = 'l', item = 'i1', answer = 'reply', status = 'answered' } = turn;
      sqlite.prepare(`INSERT INTO tutor_turns(id,lesson_id,item_id,learner_id,question,answer,status,created_at,
        after_attempt_id,help_delivered,answered_at) VALUES('turn',?,?,?,'q',?,?,'2026-10-09',?,?,?)`)
        .run(lesson, item, learner, answer, status, slot, delivered, answered);
    }
    sqlite.exec(readFileSync(new URL('../drizzle/0079_tutor_evidence.sql', import.meta.url), 'utf8'));
    if (turn.submitted) sqlite.prepare('UPDATE submissions SET created_at=?').run(turn.submitted);
    if (turn.evidence) sqlite.prepare('UPDATE tutor_turns SET evidence=?').run(turn.evidence);

    const snapshot = () => ['submissions', 'attempts', 'grades', 'tutor_turns', 'skill_states'].map(table =>
      sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot();
    const assessment = sqlite.prepare(`SELECT (${independentBriefAssessmentSql}) AS evidence FROM subjects s WHERE s.id='s'`);
    for (let replay = 0; replay < 2; replay++) {
      assert.deepEqual(JSON.parse(assessment.get().evidence), ['independent-v2', count, count]);
    }
    assert.deepEqual(snapshot(), before);
  } finally {
    sqlite.close();
  }
});
