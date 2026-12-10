import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { seedHistorical, learner, otherLearner, subject, lesson, job } from './fixtures/unified-assignment.mjs';
import { seedListeningCompetency } from '../lib/subjects/listening-competency.ts';
import { buildPlanContext } from '../lib/ai-jobs/context/plan.ts';
import { skillIdForKey } from '../lib/hash.ts';

const key = 'de-listening-comprehension';
const daily = { id: 'job_05400000000000000099', learner_id: learner, subject_id: subject };
const seed = (db, queued = daily, now) => seedListeningCompetency(db, queued, now);
const leaseOwn = `UPDATE ai_jobs SET status='leased',runner='{"goalAssignmentProtocol":1}',lease_token_sha256='x' WHERE id='${daily.id}'`;

function fixture(t) {
  const db = memoryDb({ through: '0055' });
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,role,updated) VALUES(?,'adult','t'),(?,'adult','t')").run(learner, otherLearner);
  db.sqlite.prepare("UPDATE subjects SET learning_purpose='language',target_language='de-DE',source_scope='supplemental',source_scope_review_pending=0 WHERE id=?").run(subject);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,path_order,status,origin,created_at,updated_at)
    VALUES('sk_existing',?,?,'writing','Viết thư',1,'active','user','t','t')`).run(subject, learner);
  db.sqlite.prepare(`INSERT INTO skill_states(skill_id,learner_id,subject_id,mastery,mastery_ceiling,dim_knowledge,
    dim_recognition,dim_application,dim_retention,attempts_total,evidence_hash,recompute_token,updated_at)
    VALUES('sk_existing',?,?,'developing','developing',1,1,1,0,1,'evidence','recompute','t')`).run(learner, subject);
  db.sqlite.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,
    difficulty,auto_gradable,prompt_hash,payload,created_at)
    VALUES(?,'i1',?,?,'independent','apply','short','["sk_existing"]',1,1,'prompt','{"prompt":"Viết thư"}','t')`).run(lesson, learner, subject);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at)
    VALUES('subm_fixture',?,?,'client','request','graded','2026-03-29T08:00:00Z')`).run(learner, lesson);
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,day,created_at)
    VALUES('att_fixture','subm_fixture',?,?,'i1',?,'["sk_existing"]','apply',1,'Test','none','lesson','graded','2026-03-29','2026-03-29T08:00:00Z')`).run(learner, lesson, subject);
  // The queued daily Goal job that triggers seeding; it is not leased and has no snapshot yet.
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,
    created_at,updated_at,expires_at,assignment_protocol) VALUES(?,'plan','daily','scheduled',?,?,?,40,'queued','fixture:queued','t','t','2099',1)`)
    .run(daily.id, learner, subject, '2026-03-30');
  return db;
}

test('server seeds the German competency once, visible to the Goal planner, with old work, curriculum and goal preserved', async t => {
  const db = fixture(t);
  const oldSubject = db.sqlite.prepare('SELECT * FROM subjects WHERE id=?').get(subject);
  const oldSkill = db.sqlite.prepare("SELECT * FROM skills WHERE id='sk_existing'").get();
  const preserved = ['learning_lessons', 'lesson_items', 'submissions', 'attempts', 'skill_states', 'ai_jobs', 'ai_subject_controls'];
  const snapshot = () => preserved.map(table => db.sqlite.prepare('SELECT * FROM ' + table).all());
  const before = snapshot();
  assert.equal(await seed(db), 'added');
  const id = await skillIdForKey(subject, key);
  const skill = db.sqlite.prepare('SELECT * FROM skills WHERE id=?').get(id);
  assert.equal(skill.key, key);
  assert.equal(skill.name, 'Nghe hiểu tiếng Đức');
  assert.equal(skill.path_order, 2);
  assert.equal(skill.origin, 'user');
  assert.equal(skill.status, 'active');
  assert.equal(await seed(db), 'present');
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM skills WHERE id=?').get(id), skill);
  assert.deepEqual(db.sqlite.prepare("SELECT * FROM skills WHERE id='sk_existing'").get(), oldSkill);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual({...db.sqlite.prepare('SELECT * FROM subjects WHERE id=?').get(subject)}, {
    ...oldSubject, revision: oldSubject.revision + 1, updated_at: skill.updated_at,
  });
  const planJob = { ...db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(job),
    assignment_protocol: 1, learning_day: '2026-03-30' };
  const context = await buildPlanContext(db, planJob, 'local');
  assert.equal(context.subjects[0].goal, oldSubject.goal);
  assert.deepEqual(context.subjects[0].skills.map(s => [s.skillId, s.status, s.mastery]),
    [['sk_existing', 'active', 'developing'], [id, 'active', 'not_assessed']]);
  // Skill availability alone grants no listening: provider and audio authority stay separate.
  assert.equal(context.goalAssignment.listen, undefined);
  assert.deepEqual(context.goalAssignment.listeningLanguages, []);
  assert.deepEqual(snapshot(), before);
});

test('never seeds protected profiles, strict-source, paused, sensitive, system, speech-off or unsupported books', async t => {
  const db = fixture(t);
  const unchanged = () => [db.sqlite.prepare('SELECT count(*) n FROM skills').get().n, db.sqlite.prepare('SELECT revision FROM subjects').get().revision];
  for (const [set, restore] of [
    [`INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES('${otherLearner}','${learner}','${otherLearner}','t')`, 'DELETE FROM guardians'],
    ["UPDATE learner_settings SET role='child'", "UPDATE learner_settings SET role='adult'"],
    ["UPDATE user SET status='disabled' WHERE id='" + learner + "'", "UPDATE user SET status='active' WHERE id='" + learner + "'"],
    ["UPDATE subjects SET learning_purpose='knowledge',target_language=NULL", "UPDATE subjects SET learning_purpose='language',target_language='de-DE'"],
    ["UPDATE subjects SET target_language='zh-CN'", "UPDATE subjects SET target_language='de-DE'"],
    ["UPDATE subjects SET target_language='en-US'", "UPDATE subjects SET target_language='de-DE'"],
    ["UPDATE subjects SET source_scope='notebook'", "UPDATE subjects SET source_scope='supplemental'"],
    ["UPDATE subjects SET source_scope_review_pending=1", "UPDATE subjects SET source_scope_review_pending=0"],
    ["UPDATE subjects SET status='paused'", "UPDATE subjects SET status='active'"],
    ["UPDATE subjects SET sensitivity='clinical'", "UPDATE subjects SET sensitivity='normal'"],
    ["UPDATE subjects SET system_kind='connect'", "UPDATE subjects SET system_kind=NULL"],
    [`INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at) VALUES('${subject}',1,0,'${learner}','t')`, 'DELETE FROM ai_subject_controls'],
  ]) {
    db.sqlite.exec(set);
    assert.equal(await seed(db), 'unsupported', set);
    assert.deepEqual(unchanged(), [1, 0], set);
    db.sqlite.exec(restore);
  }
  assert.equal(await seed(db, { ...daily, learner_id: otherLearner }), 'unsupported');
  assert.equal(await seed(db, { ...daily, subject_id: null }), 'unsupported');
  assert.deepEqual(unchanged(), [1, 0]);
});

test('waits while its job is leased or another plan is pending, and rechecks everything inside the atomic insert', async t => {
  for (const [state, change] of [
    ['busy', leaseOwn],
    ['busy', "UPDATE ai_jobs SET status='succeeded' WHERE id='job_05400000000000000099'"],
    ['busy', "UPDATE ai_jobs SET status='queued' WHERE id='" + job + "'"],
  ]) {
    const db = fixture(t);
    db.sqlite.exec(change);
    assert.equal(await seed(db), state, change);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM skills').get().n, 1, change);
  }
  for (const change of [
    "UPDATE subjects SET revision=revision+1",
    "UPDATE subjects SET target_language='zh-CN'",
    "UPDATE subjects SET source_scope='notebook'",
    "UPDATE learner_settings SET role='child'",
    leaseOwn,
    `INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
      VALUES('job_05400000000000000098','plan','request','on_demand','${learner}',NULL,'2026-03-30',40,'queued','fixture:shelf','t','t','2099')`,
  ]) {
    const db = fixture(t);
    const racingDb = { ...db, batch(statements) {
      db.sqlite.exec(change);
      return db.batch(statements);
    }};
    assert.notEqual(await seed(racingDb), 'added', change);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM skills').get().n, 1, change);
    assert.equal(db.sqlite.prepare('SELECT revision FROM subjects').get().revision, Number(change.includes('revision')));
  }
});

test('does not repurpose a historical ID or key, overwrite an edited row, or exceed the Goal context skill count', async t => {
  const db = fixture(t);
  const id = await skillIdForKey(subject, key);
  for (const ref of [id, key, 'key:' + key]) {
    db.sqlite.prepare('UPDATE attempts SET skill_ids=?').run(JSON.stringify([ref]));
    assert.equal(await seed(db), 'history');
  }
  db.sqlite.prepare('UPDATE attempts SET skill_ids=?').run('["sk_existing"]');
  db.sqlite.prepare('UPDATE learning_lessons SET payload=json_set(payload,\'$.targetSkills\',json_array(?))').run(id);
  assert.equal(await seed(db), 'history');
  db.sqlite.exec("UPDATE learning_lessons SET payload=json_remove(payload,'$.targetSkills')");
  db.sqlite.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<119)
    INSERT INTO skills(id,subject_id,learner_id,key,name,path_order,status,origin,created_at,updated_at)
    SELECT 'sk_old'||i,?,?,'old-'||i,'Kỹ năng mẫu',i,'retired','migration','t','t' FROM seq`).run(subject, learner);
  assert.equal(await seed(db), 'full');
  db.sqlite.exec("DELETE FROM skills WHERE id='sk_old119'");
  const fullAtInsert = { ...db, batch(statements) {
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES('sk_concurrent',?,?,'concurrent','Kỹ năng mẫu','active','user','t','t')`).run(subject, learner);
    return db.batch(statements);
  }};
  assert.equal(await seed(fullAtInsert), 'full');
  assert.equal(db.sqlite.prepare('SELECT revision FROM subjects').get().revision, 0);
  db.sqlite.exec("DELETE FROM skills WHERE id='sk_concurrent'");
  assert.equal(await seed(db), 'added');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM skills').get().n, 120);
  db.sqlite.prepare("UPDATE skills SET name='Định nghĩa khác' WHERE id=?").run(id);
  assert.equal(await seed(db), 'conflict');
  assert.equal(db.sqlite.prepare('SELECT name FROM skills WHERE id=?').get(id).name, 'Định nghĩa khác');
});

test('concurrent seeds insert one row and bump the revision once', async t => {
  const db = fixture(t);
  const states = await Promise.all([seed(db), seed(db)]);
  assert.deepEqual(states.sort(), ['added', 'present']);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM skills').get().n, 2);
  assert.equal(db.sqlite.prepare('SELECT revision FROM subjects').get().revision, 1);
});

test('rubric and nested lesson references fence historical collisions without changing evidence', async t => {
  const db = fixture(t);
  const id = await skillIdForKey(subject, key);
  const originalItem = db.sqlite.prepare('SELECT payload FROM lesson_items').get().payload;
  const originalLesson = db.sqlite.prepare('SELECT payload FROM learning_lessons').get().payload;
  const itemPayload = db.sqlite.prepare('UPDATE lesson_items SET payload=?');
  const lessonPayload = db.sqlite.prepare('UPDATE learning_lessons SET payload=?');
  const snapshot = () => ['subjects', 'skills', 'skill_states', 'learning_lessons', 'lesson_items', 'submissions', 'attempts']
    .map(table => db.sqlite.prepare('SELECT * FROM ' + table).all());

  for (const [item, storedLesson] of [
    [{rubric:[{criterion:'Hiểu ý chính',points:1,skill:id}]}, {}],
    [{}, {items:[{skills:['sk_existing'],rubric:[{criterion:'Hiểu ý chính',points:1,skill:'key:' + key}]}]}],
    [{}, {items:[{skills:[id]}]}],
    [{}, {stages:[{items:[{rubric:[{criterion:'Hiểu ý chính',points:1,skill:key}]}]}]}],
    [{}, {stages:[{items:[{skills:['key:' + key]}]}]}],
  ]) {
    itemPayload.run(JSON.stringify({...JSON.parse(originalItem), ...item}));
    lessonPayload.run(JSON.stringify({...JSON.parse(originalLesson), ...storedLesson}));
    const before = snapshot();
    assert.equal(await seed(db), 'history');
    assert.deepEqual(snapshot(), before);
  }

  // An ordinary text mention has no skill-reference semantics.
  itemPayload.run(JSON.stringify({rubric:[{criterion:id,points:1}]}));
  lessonPayload.run(JSON.stringify({title:key,items:[{prompt:id}]}));
  assert.equal(await seed(db), 'added');
  assert.ok(db.sqlite.prepare('SELECT 1 FROM skills WHERE id=?').get(id));
});
