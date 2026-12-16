import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {contextExcerpt, jobKnowledgeAllowedSql, notebookKnowledgeCoverage, publishPublicBundle, readExcerptSources, scoreNotes} from '../lib/knowledge/service.ts';
import {publicBundles, publicBundleIds, publicSharedBundleIds, publicReferenceId, publicReferenceMatches, publicReferenceNoteId, publicReferenceSource} from '../lib/knowledge/public-bundles.ts';
import {setBundleGrant, setBundleUsePaused} from '../lib/knowledge/public-bundle-owner.ts';
import {terms} from '../lib/knowledge/terms.ts';
import {coverageState} from '../lib/roadmap/coverage.ts';
import {lessonSource} from '../lib/contracts/lesson-items.ts';
import {knowledgePreview} from '../lib/knowledge/preview.ts';
import {memoryDb} from './d1-adapter.mjs';

const query = 'Python for range break';
const python = 'python-control-flow-r1';

function fixtures(t) {
  const db = memoryDb({through:'0056'});
  t.after(() => db.sqlite.close());
  const sql = db.sqlite;
  const person = sql.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo',?,'learner','active',1)");
  for (const id of ['adult','child','later']) person.run(id, id+'@example.test');
  sql.exec(`INSERT INTO learner_settings(user_id,updated,role) VALUES('adult','t','adult'),('child','t','child');
    INSERT INTO guardians(learner_id,guardian_id,created_by,created_at) VALUES('child','adult','adult','t');`);
  const insert = sql.prepare(`INSERT INTO subjects(id,learner_id,title,goal,template,status,sensitivity,topic_key,source_scope,
    source_scope_review_pending,created_by,created_at,updated_at) VALUES(?,?,?,'PRIVATE_GOAL','skill',?,'normal',?,?,0,?,'t','t')`);
  const book = (id, owner, {topic='python', scope='supplemental', state='active'}={}) => insert.run(id, owner, 'PRIVATE_TITLE '+id, state, topic, scope, owner);
  const snapshot = (subjectId, learnerId, knowledge, extra={}) => sql.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed
    FROM (SELECT ? AS context_snapshot,? AS subject_id,? AS learner_id,'plan' AS kind) AS ai_jobs`)
    .get(JSON.stringify({subjects:[{subjectId,sourceScope:extra.scope}],knowledge,...extra.context}), subjectId, learnerId).allowed;
  return {db, sql, book, snapshot};
}

const counts = sql => sql.prepare(`SELECT
  (SELECT count(*) FROM knowledge_versions) AS versions,(SELECT count(*) FROM knowledge_sources) AS sources,
  (SELECT count(*) FROM knowledge_notes) AS notes,(SELECT count(*) FROM knowledge_links) AS links,
  (SELECT count(*) FROM knowledge_gaps) AS gaps,(SELECT count(*) FROM reviewed_public_source_grants) AS grants,
  (SELECT count(*) FROM reviewed_public_source_control) AS control`).get();

test('the reviewed shared catalogue is pinned: five defaults and valid metadata in both catalogues', () => {
  // Editing reviewed text or provenance must come with a new bundle revision id
  // and a fresh review; update this digest only in that same change.
  assert.equal(createHash('sha256').update(JSON.stringify(Object.fromEntries(publicSharedBundleIds.map(id=>[id,publicBundles[id]])))).digest('hex'),
    'baef8dd911b9fd28bbdaf6a4ea85625ee0a3507868dd122e18baf28f2713b95c');
  assert.deepEqual(publicSharedBundleIds, ['german-daily-practice-r1','mandarin-hsk-one-r1','english-present-simple-r1','python-control-flow-r1','rust-control-flow-r1']);
  for (const id of publicBundleIds) {
    const bundle = publicBundles[id];
    assert.match(publicReferenceId(id), /^[a-zA-Z0-9_:-]{1,120}$/);
    assert.equal(new URL(bundle.source.url).protocol, 'https:');
    const {url, title, readScope, retrievedAt, publishedAt} = publicReferenceSource(publicReferenceId(id));
    assert.ok(lessonSource.safeParse({url, title, readScope, retrievedAt, publishedAt}).success, id);
    bundle.notes.forEach((note, index) => {
      assert.match(publicReferenceNoteId(id, index), /^[a-zA-Z0-9_:-]{1,120}$/);
      // The anchor of each focus must occur in its own note, or it could never score.
      assert.ok(terms(note.heading+' '+note.body).includes(bundle.focus[index].anchor), id+':'+index);
    });
  }
});

test('every existing and future profile reads matching references with nothing written and no network', async t => {
  const {db, sql, book} = fixtures(t);
  const fetchCalls = [];
  t.mock.method(globalThis, 'fetch', async (...args) => { fetchCalls.push(args); throw new Error('no egress'); });
  book('adult-book','adult'); book('child-book','child');
  const before = counts(sql);
  // A profile and notebook created after release need no setting, row or click.
  sql.exec("INSERT INTO user(id,name,email,role,status,updated_at) VALUES('new-profile','Demo','new@example.test','learner','active',1)");
  book('new-book','new-profile');
  for (const [subjectId, learnerId] of [['adult-book','adult'],['child-book','child'],['new-book','new-profile']]) {
    const excerpt = await contextExcerpt(db, {subjectId, learnerId, query});
    assert.deepEqual(excerpt.notes.map(note => note.id), [publicReferenceNoteId(python,1)], subjectId);
    assert.equal(excerpt.versionSeq, null);
    assert.doesNotMatch(JSON.stringify(excerpt), /PRIVATE_|adult|child|new-profile/);
    assert.deepEqual((await readExcerptSources(db, excerpt, subjectId)).map(source => source.id), [publicReferenceId(python)]);
    assert.equal(await notebookKnowledgeCoverage(db, learnerId, subjectId), 'public-reference-default');
    sql.prepare("INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,situation,skill_ids,requires,band,kind,status,origin,created_at,updated_at) VALUES(?,?,?,1,'Vòng lặp for range','Dùng range','Bài tập','[\"sk\"]','[]',1,'new','open','migration','t','t')")
      .run('step-'+subjectId, learnerId, subjectId);
    assert.deepEqual((await coverageState(db, learnerId, subjectId)).missing, [], 'a matched reference covers the step without a Knowledge version');
  }
  const after = counts(sql);
  assert.deepEqual(after, before, 'no Knowledge rows, links, gaps, grants or controls are written');
  assert.deepEqual(fetchCalls, []);
  assert.deepEqual(await knowledgePreview(db), {topics:[]}, 'Sunday reader unchanged');
});

test('relevance: other topics, unrelated phrases and generic words never select a reference', () => {
  assert.deepEqual(publicReferenceMatches('Python for range break','de-cefr'), []);
  assert.deepEqual(publicReferenceMatches('Python said something','python'), []);
  assert.deepEqual(publicReferenceMatches('arrange a list','python'), []);
  assert.deepEqual(publicReferenceMatches('HSK 1 exam format','python'), []);
  assert.deepEqual(publicReferenceMatches('Vòng lặp và range','python').map(note=>[note.id,note.score]), [[publicReferenceNoteId(python,1),3]]);
  assert.deepEqual(publicReferenceMatches('Rust iterator','rust').map(note=>[note.heading,note.score]), [['Rust: loop, while và for',1]]);
});

test('queued jobs: references bind only to their notebook topic, live policy, and real catalog ids', async t => {
  const {db, sql, book, snapshot} = fixtures(t);
  book('py','adult'); book('de','adult',{topic:'de-cefr'}); book('other','child');
  const excerpt = await contextExcerpt(db, {subjectId:'py', learnerId:'adult', query});
  assert.equal(snapshot('py','adult',excerpt), 1);
  const forged = (patch) => ({...excerpt, notes:excerpt.notes.map(note => ({...note, ...patch}))});
  assert.equal(snapshot('py','adult',forged({id:publicReferenceId(python)+':n9'})), 0, 'unknown note');
  assert.equal(snapshot('py','adult',forged({sourceId:publicReferenceId('rust-control-flow-r1')})), 0, 'note of another bundle');
  assert.equal(snapshot('py','adult',forged({id:'reviewed-public:https://example.test/injected'})), 0, 'URL-shaped id');
  assert.equal(snapshot('de','adult',excerpt), 0, 'different topic');
  assert.equal(snapshot('other','adult',excerpt), 0, 'another profile');
  assert.equal(snapshot('py','adult',excerpt,{scope:'notebook'}), 0, 'strict request snapshot');
  assert.deepEqual(await readExcerptSources(db, forged({id:publicReferenceId(python)+':n9'}), 'py'), []);
  assert.deepEqual(await readExcerptSources(db, excerpt, 'py', true), [], 'owned-only reads never open a reference');
  const source = publicReferenceSource(publicReferenceId(python));
  const reading = {languagePlan:{subjectId:'py',readingSources:[{id:source.id}]}};
  assert.equal(snapshot('py','adult',undefined,{context:reading}), 1);
  assert.equal(snapshot('py','adult',undefined,{context:{languagePlan:{subjectId:'other',readingSources:[{id:source.id}]}}}), 0);
  for (const [change, undo] of [
    ["UPDATE subjects SET source_scope_review_pending=1 WHERE id='py'","UPDATE subjects SET source_scope_review_pending=0 WHERE id='py'"],
    ["UPDATE subjects SET sensitivity='clinical' WHERE id='py'","UPDATE subjects SET sensitivity='normal' WHERE id='py'"],
    ["UPDATE subjects SET status='paused' WHERE id='py'","UPDATE subjects SET status='active' WHERE id='py'"],
    ["UPDATE user SET status='disabled' WHERE id='adult'","UPDATE user SET status='active' WHERE id='adult'"],
  ]) {
    sql.exec(change);
    assert.equal(snapshot('py','adult',excerpt), 0, change);
    sql.exec(undo);
  }
  await setBundleUsePaused(db,'owner',true);
  assert.equal(snapshot('py','adult',excerpt), 0);
  await setBundleUsePaused(db,'owner',false);
  await setBundleGrant(db,'owner','adult',false);
  assert.equal(snapshot('py','adult',excerpt), 0);
  await setBundleGrant(db,'owner','adult',true);
  assert.equal(snapshot('py','adult',excerpt), 1);
});

test('old queued jobs that cite a stored copy keep their original explicit-grant check; new contexts never use it', async t => {
  const {db, sql, book, snapshot} = fixtures(t);
  book('granted','adult'); book('guarded','child');
  await publishPublicBundle(db, python, 'owner');
  const stored = async (subjectId, learnerId) => {
    const seq = sql.prepare("SELECT seq FROM knowledge_versions WHERE status='active'").get().seq;
    return {versionSeq:seq, notes:await scoreNotes(db, query, subjectId, seq, 6, undefined, learnerId)};
  };
  assert.deepEqual((await stored('granted','adult')).notes, [], 'no stored copy without the old approval');
  sql.prepare("INSERT INTO reviewed_public_source_grants VALUES('adult',1,'owner','t')").run();
  const legacy = await stored('granted','adult');
  assert.equal(legacy.notes.length, 1);
  assert.notEqual(legacy.notes[0].sourceId, publicReferenceId(python));
  assert.equal(snapshot('granted','adult',legacy), 1, 'pending job from the previous release still validates');
  assert.equal(snapshot('guarded','child',{...legacy}), 0, 'stored copy never extends to a profile without the old approval');
  assert.equal((await readExcerptSources(db, legacy, 'granted')).length, 1);
  await setBundleUsePaused(db,'owner',true);
  assert.equal(snapshot('granted','adult',legacy), 0, 'pause still stops a stored copy');
  await setBundleUsePaused(db,'owner',false);
  const fresh = await contextExcerpt(db, {subjectId:'granted', learnerId:'adult', query});
  assert.deepEqual(fresh.notes.map(note => note.sourceId), [publicReferenceId(python)], 'one copy, from the fixed catalog');
});
