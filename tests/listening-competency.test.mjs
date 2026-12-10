import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { memoryDb } from './d1-adapter.mjs';
import { seedHistorical, learner, otherLearner, subject, lesson, job } from './fixtures/unified-assignment.mjs';
import { addListeningCompetency, listeningCompetencyState } from '../lib/subjects/listening-competency.ts';
import { buildPlanContext } from '../lib/ai-jobs/context/plan.ts';
import { skillIdForKey } from '../lib/hash.ts';
import { MANAGE_COOKIE, PROFILE_COOKIE, signValue } from '../lib/household.ts';

const key = 'de-listening-comprehension';
const origin = 'https://local-fixture.invalid';
const path = '/api/subjects/' + subject + '/listening-competency';
const placeholder = 'synthetic-cookie-value-for-local-tests-only';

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
  return db;
}

test('German competency is visible in the real Goal plan context, with old work and authority preserved', async t => {
  const db = fixture(t);
  const oldSubject = db.sqlite.prepare('SELECT * FROM subjects WHERE id=?').get(subject);
  const preserved = ['learning_lessons', 'lesson_items', 'submissions', 'attempts', 'skill_states', 'ai_jobs', 'ai_subject_controls'];
  const snapshot = () => preserved.map(table => db.sqlite.prepare('SELECT * FROM ' + table).all());
  const before = snapshot();
  const first = await addListeningCompetency(db, learner, subject, oldSubject.revision);
  const skill = db.sqlite.prepare('SELECT * FROM skills WHERE id=?').get(first.skillId);
  assert.equal(first.skillId, await skillIdForKey(subject, key));
  assert.equal(skill.key, key);
  assert.equal(skill.name, 'Nghe hiểu tiếng Đức');
  assert.equal(skill.path_order, 2);
  assert.equal(skill.origin, 'user');
  assert.equal(await listeningCompetencyState(db, learner, subject), 'added');
  assert.deepEqual(await addListeningCompetency(db, learner, subject, oldSubject.revision), first);
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM skills WHERE id=?').get(skill.id), skill);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual({...db.sqlite.prepare('SELECT * FROM subjects WHERE id=?').get(subject)}, {
    ...oldSubject, revision: oldSubject.revision + 1, updated_at: skill.updated_at,
  });
  const planJob = { ...db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(job),
    assignment_protocol: 1, learning_day: '2026-03-30' };
  const context = await buildPlanContext(db, planJob, 'local');
  assert.equal(context.subjects[0].goal, oldSubject.goal);
  assert.deepEqual(context.subjects[0].skills.map(s => [s.skillId, s.status, s.mastery]),
    [['sk_existing', 'active', 'developing'], [skill.id, 'active', 'not_assessed']]);
  assert.equal(context.subjects[0].skills[1].key, key);
  assert.equal(context.goalAssignment.listen, undefined);
  assert.deepEqual(context.goalAssignment.listeningLanguages, []);
  assert.deepEqual(snapshot(), before);
});

test('rechecks eligibility and revision inside the atomic insert', async t => {
  for (const change of [
    "UPDATE subjects SET revision=revision+1",
    "UPDATE subjects SET target_language='zh-CN'",
    "UPDATE subjects SET source_scope='notebook'",
    "UPDATE learner_settings SET role='child'",
    "UPDATE ai_jobs SET status='leased'",
  ]) {
    const db = fixture(t);
    const racingDb = { ...db, batch(statements) {
      db.sqlite.exec(change);
      return db.batch(statements);
    }};
    await assert.rejects(addListeningCompetency(racingDb, learner, subject, 0), { status: 409 });
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM skills').get().n, 1, change);
    assert.equal(db.sqlite.prepare('SELECT revision FROM subjects').get().revision, Number(change.includes('revision')));
  }
});

test('does not repurpose a historical ID or key or exceed the Goal context skill count', async t => {
  const db = fixture(t);
  const id = await skillIdForKey(subject, key);
  for (const ref of [id, key, 'key:' + key]) {
    db.sqlite.prepare('UPDATE attempts SET skill_ids=?').run(JSON.stringify([ref]));
    await assert.rejects(addListeningCompetency(db, learner, subject, 0), /Lịch sử sổ/);
  }
  db.sqlite.prepare('UPDATE attempts SET skill_ids=?').run('["sk_existing"]');
  db.sqlite.prepare('UPDATE learning_lessons SET payload=json_set(payload,\'$.targetSkills\',json_array(?))').run(id);
  await assert.rejects(addListeningCompetency(db, learner, subject, 0), /Lịch sử sổ/);
  db.sqlite.exec("UPDATE learning_lessons SET payload=json_remove(payload,'$.targetSkills')");
  db.sqlite.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<119)
    INSERT INTO skills(id,subject_id,learner_id,key,name,path_order,status,origin,created_at,updated_at)
    SELECT 'sk_old'||i,?,?,'old-'||i,'Kỹ năng mẫu',i,'retired','migration','t','t' FROM seq`).run(subject, learner);
  assert.equal(await listeningCompetencyState(db, learner, subject), 'full');
  await assert.rejects(addListeningCompetency(db, learner, subject, 0), /120/);
  db.sqlite.exec("DELETE FROM skills WHERE id='sk_old119'");
  const fullAtInsert = { ...db, batch(statements) {
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES('sk_concurrent',?,?,'concurrent','Kỹ năng mẫu','active','user','t','t')`).run(subject, learner);
    return db.batch(statements);
  }};
  await assert.rejects(addListeningCompetency(fullAtInsert, learner, subject, 0), { status: 409 });
  assert.equal(db.sqlite.prepare('SELECT revision FROM subjects').get().revision, 0);
  db.sqlite.exec("DELETE FROM skills WHERE id='sk_concurrent'");
  await addListeningCompetency(db, learner, subject, 0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM skills').get().n, 120);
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
    await assert.rejects(addListeningCompetency(db, learner, subject, 0), /Lịch sử sổ/);
    assert.deepEqual(snapshot(), before);
  }

  // An ordinary text mention has no skill-reference semantics.
  itemPayload.run(JSON.stringify({rubric:[{criterion:id,points:1}]}));
  lessonPayload.run(JSON.stringify({title:key,items:[{prompt:id}]}));
  const result = await addListeningCompetency(db, learner, subject, 0);
  assert.equal(result.skillId, id);
});

test('nested POST uses real household auth and D1, rejecting other owners, scopes and request fields', async t => {
  const bundle = await build({
    stdin: { contents: `
      import { POST } from './app/api/subjects/[id]/listening-competency/route.ts';
      export default { fetch(request) {
        const id = new URL(request.url).pathname.split('/')[3];
        return POST(request, { params: Promise.resolve({id}) });
      }};
    `, resolveDir: new URL('..', import.meta.url).pathname },
    bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['cloudflare:workers'],
    plugins: [{ name: 'direct-household-request', setup(builder) {
      builder.onResolve({ filter: /^(next\/headers|\.\/runtime)$/ }, ({ path, importer }) =>
        path === 'next/headers' || importer.endsWith('/lib/auth/session.ts') ? { path, namespace: 'unused' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'unused' }, () => ({
        contents: "export function headers(){throw Error('Use Request headers')};export function getHubAuth(){throw Error('Account auth is outside this fixture')}",
      }));
    }}],
  });
  const mf = new Miniflare({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-05-15',
    d1Databases: { DB: 'synthetic-listening-competency' },
    bindings: {
      HOUSEHOLD_GATE: 'access', PROFILE_COOKIE_SECRET: placeholder,
      HOUSEHOLD_LEGACY_PROFILE_IDS: [learner, otherLearner].join(','),
    },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const source = fixture(t);
  const schema = source.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await db.batch(schema.map(row => db.prepare(row.sql)));
  for (const table of ['user', 'learner_settings', 'subjects', 'skills']) {
    for (const row of source.sqlite.prepare('SELECT * FROM ' + table).all()) {
      const fields = Object.keys(row);
      await db.prepare(`INSERT INTO "${table}" (${fields.map(field => '"'+field+'"').join(',')})
        VALUES (${fields.map(() => '?').join(',')})`).bind(...Object.values(row)).run();
    }
  }
  const cookie = async id => PROFILE_COOKIE + '=' + await signValue(placeholder, id);
  const self = await cookie(learner);
  const other = await cookie(otherLearner);
  const manage = MANAGE_COOKIE + '=' + await signValue(placeholder, String(Math.floor(Date.now()/1000) + 60));
  const send = (options = {}) => mf.dispatchFetch(origin + path + (options.query ?? ''), {
    method: 'POST',
    headers: { origin, cookie: self, 'content-type': 'application/json', ...options.headers },
    body: JSON.stringify(options.body ?? { revision: 0 }),
  });

  for (const [options, status] of [
    [{ headers: { origin: 'https://elsewhere.invalid' } }, 403],
    [{ headers: { cookie: '' } }, 401],
    [{ headers: { cookie: other } }, 404],
    [{ headers: { cookie: other + '; ' + manage } }, 404],
    [{ query: '?learner=' + otherLearner }, 400],
    [{ body: { revision: 0, name: 'client-controlled' } }, 400],
    [{ body: { revision: 1 } }, 409],
  ]) assert.equal((await send(options)).status, status, JSON.stringify(options.query ?? options.body ?? status));

  await db.prepare('INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,?)').bind(otherLearner, learner, otherLearner, 't').run();
  assert.equal((await send()).status, 404);
  assert.equal((await send({ headers: { cookie: other } })).status, 404);
  await db.prepare('DELETE FROM guardians').run();

  for (const [set, restore] of [
    ["UPDATE learner_settings SET role='child'", "UPDATE learner_settings SET role='adult'"],
    ["UPDATE subjects SET learning_purpose='knowledge',target_language=NULL", "UPDATE subjects SET learning_purpose='language',target_language='de-DE'"],
    ["UPDATE subjects SET target_language='zh-CN'", "UPDATE subjects SET target_language='de-DE'"],
    ["UPDATE subjects SET source_scope='notebook'", "UPDATE subjects SET source_scope='supplemental'"],
    ["UPDATE subjects SET source_scope_review_pending=1", "UPDATE subjects SET source_scope_review_pending=0"],
    ["UPDATE subjects SET status='paused'", "UPDATE subjects SET status='active'"],
    ["UPDATE subjects SET sensitivity='clinical'", "UPDATE subjects SET sensitivity='normal'"],
    ["UPDATE subjects SET system_kind='connect'", "UPDATE subjects SET system_kind=NULL"],
  ]) {
    await db.prepare(set).run();
    assert.equal((await send()).status, 404, set);
    await db.prepare(restore).run();
  }
  await db.prepare(`INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at)
    VALUES(?,0,0,?,'t')`).bind(subject, learner).run();
  assert.equal((await send()).status, 404);
  await db.prepare('DELETE FROM ai_subject_controls').run();

  const results = await Promise.all([send(), send()]);
  const id = await skillIdForKey(subject, key);
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await result.json(), { skillId: id });
  }
  assert.equal((await db.prepare('SELECT revision FROM subjects').first()).revision, 1);
  assert.equal((await db.prepare('SELECT count(*) n FROM skills').first()).n, 2);
  await db.prepare("UPDATE skills SET name='Định nghĩa khác' WHERE id=?").bind(id).run();
  assert.equal((await send({ body: { revision: 1 } })).status, 409);
  assert.equal((await db.prepare('SELECT name FROM skills WHERE id=?').bind(id).first()).name, 'Định nghĩa khác');
});
