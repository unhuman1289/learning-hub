import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {memoryDb} from './d1-adapter.mjs';
import {checkEdition, classifyNotebook, latestKnowledgeWeekly, runWeeklyKnowledgeMaintenance, scanWeeklyNotebooks, weeklyAttemptLimit, weeklyFamilies} from '../lib/knowledge/weekly.ts';
import {berlinKnowledgeWeek, isBerlinKnowledgeWeeklyTime} from '../lib/knowledge/weekly-schedule.mjs';
import {builtInPublicBundle, publicBundleFamilies, publicBundleFamily, publicBundleIds, publicSharedBundleIds, publicBundles, publicReferenceId} from '../lib/knowledge/public-bundles.ts';
import {contextExcerpt, countNotebookKnowledgeCoverage, jobKnowledgeAllowedSql, notebookKnowledgeCoverage, publishPublicBundle, readExcerptSources,
  scoreNotes, selectedPublicEditions, stage, upsertSource} from '../lib/knowledge/service.ts';
import {knowledgePreview} from '../lib/knowledge/preview.ts';
import {backupColumns, buildRestoreSql} from '../lib/backup-contract.mjs';

// Sunday 13/12/2026 04:10 Berlin (CET) and the following Sundays.
const sunday = new Date('2026-12-13T03:10:00Z');
const later = minutes => new Date(sunday.getTime() + minutes*60000);
const nextWeek = weeks => new Date(sunday.getTime() + weeks*7*86400000);
const clock = at => ({now: () => at});
const german = 'german-daily-practice-r1';

function fixtures(t, options) {
  const db = memoryDb({through:'0056', ...options});
  t.after(() => db.sqlite.close());
  const sql = db.sqlite;
  const person = sql.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,?,?,?,?,1)");
  const settings = sql.prepare("INSERT INTO learner_settings(user_id,updated,role) VALUES(?,'t',?)");
  for (const [id, role, status='active'] of [
    ['member-a','adult'], ['member-b','adult'], ['member-c','adult'], ['minor','child'], ['guarded','adult'], ['gone','adult','disabled'],
  ]) { person.run(id, 'NAME_CANARY_'+id, id+'@example.test', 'learner', status); settings.run(id, role); }
  sql.exec("INSERT INTO guardians(learner_id,guardian_id,created_by,created_at) VALUES('guarded','member-a','member-a','t')");
  // member-c stopped public references for their profile.
  sql.exec("INSERT INTO reviewed_public_source_grants(learner_id,approved,acted_by,acted_at) VALUES('member-c',0,'owner','t')");
  const insert = sql.prepare(`INSERT INTO subjects(id,learner_id,title,goal,curriculum,template,status,sensitivity,topic_key,source_scope,
    source_scope_review_pending,learning_purpose,target_language,system_kind,created_by,created_at,updated_at)
    VALUES(?,?,?,'GOAL_CANARY','CURRICULUM_CANARY','skill',?,?,?,?,?,?,?,?,'member-a','t','t')`);
  function book(id, owner, {topic=null, scope='supplemental', pending=0, sensitivity='normal', state='active', purpose=null, language=null, kind=null}={}) {
    insert.run(id, owner, 'TITLE_CANARY_'+id, state, sensitivity, topic, scope, pending, purpose, language, kind);
  }
  return {db, sql, book};
}

/** 12 scanned notebooks over 5 profiles; 5 more rows that must not be scanned. */
function family(book) {
  book('a-de', 'member-a', {topic:'de-cefr'});
  book('b-de', 'member-b', {topic:'de-cefr'});              // two profiles, same topic
  book('minor-de', 'minor', {topic:'de-cefr'});             // child profile is maintained too
  book('a-py', 'member-a', {topic:'python'});               // non-language curated topic
  book('a-toan', 'member-a', {topic:'vn-gdpt-toan-7'});     // fixed topic without a reviewed edition
  book('a-custom', 'member-a', {topic:'custom:private-label-canary'});
  book('b-none', 'member-b');                               // no topic
  book('b-zh', 'member-b', {purpose:'language', language:'zh-CN'}); // structured target language, no topic key
  book('a-strict-rust', 'member-a', {topic:'rust', scope:'notebook'});
  book('guarded-pending-en', 'guarded', {topic:'en-cefr', pending:1});
  book('a-clinical-en', 'member-a', {topic:'en-cefr', sensitivity:'clinical'});
  book('c-py', 'member-c', {topic:'python'});               // profile stopped public references
  book('a-archived', 'member-a', {topic:'rust', state:'archived'});
  book('a-setup', 'member-a', {topic:'rust', state:'setup'});
  book('a-explore', 'member-a', {kind:'explore'});
  book('gone-en', 'gone', {topic:'en-cefr'});
  book('b-paused', 'member-b', {topic:'en-cefr', state:'paused'});
}

function noFetch(t) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (...args) => { calls.push(args); throw new Error('weekly maintenance must not fetch'); };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

const lessonSnapshot = sql => JSON.stringify(sql.prepare('SELECT * FROM learning_lessons ORDER BY id').all());
const knowledgeRows = sql => sql.prepare(`SELECT (SELECT count(*) FROM knowledge_versions) versions,(SELECT count(*) FROM knowledge_sources) sources,
  (SELECT count(*) FROM knowledge_links) links,(SELECT count(*) FROM knowledge_changes) changes`).get();
const editionRows = sql => sql.prepare('SELECT family,edition_id,previous_edition_id,adopted_week FROM public_reference_editions ORDER BY family').all().map(row => ({...row}));
const byFamily = receipt => Object.fromEntries(receipt.families.map(entry => [entry.family, entry]));
const query = {de:'Alltagsdeutsch Bus fahren', py:'Python for range break'};
const guard = (sql, subjectId, learnerId, knowledge) => sql.prepare(`SELECT (${jobKnowledgeAllowedSql}) AS allowed
  FROM (SELECT ? AS context_snapshot,? AS subject_id,? AS learner_id,'plan' AS kind) AS ai_jobs`)
  .get(JSON.stringify({subjects:[{subjectId}],knowledge}), subjectId, learnerId).allowed;

test('the weekly slot is Sunday 04:10–05:50 Berlin across both DST transitions', () => {
  for (const [stamp, expected] of [
    ['2026-12-13T03:10:00Z', true], ['2026-12-13T04:50:00Z', true], ['2026-12-13T03:00:00Z', false], ['2026-12-13T05:10:00Z', false],
    ['2026-07-19T02:10:00Z', true], ['2026-07-19T03:50:00Z', true], ['2026-07-19T03:10:00Z', true],
    ['2026-03-29T02:10:00Z', true], ['2026-10-25T03:10:00Z', true], ['2026-12-13T03:15:00Z', false], ['2026-12-14T03:10:00Z', false],
  ]) assert.equal(isBerlinKnowledgeWeeklyTime(stamp), expected, stamp);
  assert.equal(isBerlinKnowledgeWeeklyTime('invalid'), false);
  assert.equal(berlinKnowledgeWeek(new Date('2026-12-12T23:30:00Z')), '2026-12-13');
  assert.equal(berlinKnowledgeWeek(new Date('2026-07-18T22:30:00Z')), '2026-07-19');
});

test('one catalog: every family has a review policy, a built-in first revision and distinct typed revisions', () => {
  assert.deepEqual(Object.keys(weeklyFamilies).sort(), [...publicBundleFamilies].sort(), 'policy and catalog cannot drift apart');
  for (const family of publicBundleFamilies) assert.equal(builtInPublicBundle(family), family+'-r1');
  const revisions = publicBundleIds.map(id => publicBundles[id].source.url+'\n'+publicBundles[id].source.retrievedAt);
  assert.equal(new Set(revisions).size, revisions.length);
  for (const id of publicSharedBundleIds) assert.equal(checkEdition(id, weeklyFamilies[publicBundleFamily(id)], sunday).ok, true, id);
});

test('every active notebook of every active profile is scanned with the shared denominator; one edition per topic is recorded', async t => {
  const fetches = noFetch(t);
  const {db, sql, book} = fixtures(t);
  family(book);
  const lessons = lessonSnapshot(sql), preview = await knowledgePreview(db), knowledge = knowledgeRows(sql);
  const before = await selectedPublicEditions(db);

  const run = await runWeeklyKnowledgeMaintenance(db, sunday, clock(sunday));
  assert.equal(run.status, 'verified');
  const {receipt} = run;
  const denominator = (await countNotebookKnowledgeCoverage(db)).reduce((sum, row) => sum + row.books, 0);
  assert.equal(receipt.measures.scannedNotebooks, 12);
  assert.equal(receipt.measures.scannedNotebooks, denominator, 'the internal all-scope denominator of the admin overview');
  assert.equal(receipt.measures.scannedProfiles, 5);
  assert.equal(receipt.measures.matchedNotebooks, 5);
  assert.equal(receipt.measures.editionsRecordedThisWeek, 3, 'one row per family with demand, not per notebook');
  assert.equal(receipt.measures.editionsChangedThisWeek, 0, 'recording the built-in edition changes nothing learners receive');
  assert.equal(receipt.measures.savedLessonsCitingEditions, 0, 'matched and recorded are not use');
  assert.deepEqual(receipt.outcomes, {
    'matched':5, 'strict-own-sources':3, 'public-sources-off':1, 'public-sources-paused':0,
    'unresolved-no-topic':1, 'unresolved-custom-topic':1, 'unresolved-no-curated-source':1,
  });
  assert.equal(receipt.topics.customDistinct, 1);
  assert.deepEqual(receipt.topics.fixed.find(row => row.topic === 'de-cefr'), {topic:'de-cefr', notebooks:3, curated:true, matched:3});
  assert.ok(receipt.remaining.includes('new-source-discovery-off'));

  const families = byFamily(receipt);
  for (const name of ['german-daily-practice', 'mandarin-hsk-one', 'python-control-flow'])
    assert.deepEqual([families[name].state, families[name].selectedEdition, families[name].changed], ['recorded', name+'-r1', false], name);
  assert.equal(families['german-daily-practice'].wantedNotebooks, 3);
  for (const name of ['english-present-simple', 'rust-control-flow'])
    assert.equal(families[name].state, 'not-needed', 'strict and stopped notebooks create no demand: '+name);
  assert.deepEqual(editionRows(sql), [
    {family:'german-daily-practice', edition_id:german, previous_edition_id:german, adopted_week:'2026-12-13'},
    {family:'mandarin-hsk-one', edition_id:'mandarin-hsk-one-r1', previous_edition_id:'mandarin-hsk-one-r1', adopted_week:'2026-12-13'},
    {family:'python-control-flow', edition_id:'python-control-flow-r1', previous_edition_id:'python-control-flow-r1', adopted_week:'2026-12-13'},
  ]);
  assert.deepEqual(await selectedPublicEditions(db), before, 'the recorded rows select exactly what the built-in default selected');

  // Per notebook, computed from structured fields only and never stored.
  const scan = await scanWeeklyNotebooks(db);
  assert.doesNotMatch(JSON.stringify(scan), /CANARY/);
  const served = new Set(['de-cefr','zh-hsk','python','en-cefr','rust']);
  assert.deepEqual(Object.fromEntries(scan.map(row => [row.id, [classifyNotebook(row, served, false), row.custom ? null : row.topic, row.via]])), {
    'a-de':['matched','de-cefr','topic_key'], 'b-de':['matched','de-cefr','topic_key'], 'minor-de':['matched','de-cefr','topic_key'],
    'a-py':['matched','python','topic_key'], 'b-zh':['matched','zh-hsk','target_language'],
    'a-toan':['unresolved-no-curated-source','vn-gdpt-toan-7','topic_key'],
    'a-custom':['unresolved-custom-topic',null,'topic_key'], 'b-none':['unresolved-no-topic',null,null],
    'a-strict-rust':['strict-own-sources','rust','topic_key'], 'guarded-pending-en':['strict-own-sources','en-cefr','topic_key'],
    'a-clinical-en':['strict-own-sources','en-cefr','topic_key'], 'c-py':['public-sources-off','python','topic_key'],
  });

  const stored = JSON.stringify(sql.prepare('SELECT * FROM knowledge_weekly_runs').all()) + JSON.stringify(sql.prepare('SELECT * FROM public_reference_editions').all());
  assert.doesNotMatch(stored, /CANARY|example\.test|private-label|member-|minor|guarded/, 'no titles, goals, custom labels or profile ids');
  assert.deepEqual(knowledgeRows(sql), knowledge, 'no Knowledge version, source copy, link or change is written');
  assert.equal(lessonSnapshot(sql), lessons, 'no saved lesson changes');
  assert.deepEqual(await knowledgePreview(db), preview, 'the external aggregate reader is unchanged');
  assert.equal(fetches.length, 0);

  // A later tick of a verified week is a single read.
  assert.deepEqual(await runWeeklyKnowledgeMaintenance(db, later(20), clock(later(20))), {week:'2026-12-13', status:'skipped', current:'verified'});
  assert.equal((await latestKnowledgeWeekly(db)).status, 'verified');
});

test('recorded editions are the lookup: matched books read them without grants, strict books and stored protected copies stay closed', async t => {
  noFetch(t);
  const {db, sql, book} = fixtures(t);
  family(book);
  book('a-strict-de', 'member-a', {topic:'de-cefr', scope:'notebook'});
  // A copy stored by the earlier owner-approval flow keeps its explicit-grant rule.
  await publishPublicBundle(db, 'python-control-flow-r1', 'owner');
  await runWeeklyKnowledgeMaintenance(db, sunday, clock(sunday));

  const excerpt = await contextExcerpt(db, {subjectId:'a-de', learnerId:'member-a', query:query.de});
  assert.deepEqual(excerpt.notes.map(note => note.sourceId), [publicReferenceId(german)], 'no approval or stored copy needed');
  assert.deepEqual((await readExcerptSources(db, excerpt, 'a-de')).map(source => source.id), [publicReferenceId(german)]);
  assert.equal(guard(sql, 'a-de', 'member-a', excerpt), 1);
  assert.ok(await contextExcerpt(db, {subjectId:'minor-de', learnerId:'minor', query:query.de}), 'child profiles read public text too');
  assert.equal(await contextExcerpt(db, {subjectId:'a-strict-de', learnerId:'member-a', query:query.de}), undefined, 'strict notebook gets nothing');
  assert.equal(guard(sql, 'a-strict-de', 'member-a', excerpt), 0);
  assert.equal(await notebookKnowledgeCoverage(db, 'member-a', 'a-strict-de'), 'needs-owned-source');
  assert.equal(await contextExcerpt(db, {subjectId:'c-py', learnerId:'member-c', query:query.py}), undefined, 'a profile stop holds');

  const seq = sql.prepare("SELECT seq FROM knowledge_versions WHERE status='active'").get().seq;
  assert.deepEqual(await scoreNotes(db, query.py, 'a-py', seq, 6, undefined, 'member-a'), [], 'the stored copy is not opened to ungranted profiles');
  const python = await contextExcerpt(db, {subjectId:'a-py', learnerId:'member-a', query:query.py});
  assert.deepEqual(python.notes.map(note => note.sourceId), [publicReferenceId('python-control-flow-r1')], 'one reference, from the catalog');
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_sources WHERE created_by LIKE 'reviewed-public:%'").get().n, 1, 'weekly adds no copy');
});

test('a quiet week writes nothing; a new notebook is picked up by default the next Sunday', async t => {
  noFetch(t);
  const {db, sql, book} = fixtures(t);
  family(book);
  await runWeeklyKnowledgeMaintenance(db, sunday, clock(sunday));
  const rows = editionRows(sql);

  const quiet = await runWeeklyKnowledgeMaintenance(db, nextWeek(1), clock(nextWeek(1)));
  assert.equal(quiet.status, 'verified');
  assert.equal(quiet.receipt.measures.editionsRecordedThisWeek, 0);
  assert.ok(quiet.receipt.families.every(entry => ['unchanged','not-needed'].includes(entry.state)));
  assert.deepEqual(editionRows(sql), rows, 'replay is a no-op');

  book('b-en-new', 'member-b', {topic:'en-cefr'});
  const grown = await runWeeklyKnowledgeMaintenance(db, nextWeek(2), clock(nextWeek(2)));
  assert.equal(grown.receipt.measures.scannedNotebooks, 13);
  assert.equal(byFamily(grown.receipt)['english-present-simple'].state, 'recorded');
  assert.equal(editionRows(sql).length, 4);
  assert.equal(sql.prepare('SELECT count(*) n FROM knowledge_weekly_runs').get().n, 3, 'one receipt per week');
});

test('saved-lesson citations are counted separately and only for the exact edition', async t => {
  noFetch(t);
  const {db, sql, book} = fixtures(t);
  family(book);
  const source = publicBundles[german].source;
  const lesson = sql.prepare(`INSERT INTO learning_lessons(id,user_id,payload,assigned_date,updated,subject_id,package_version,template,kind,slot)
    VALUES(?,?,?,?,'t',?,'3','reading','new','extra')`);
  const payload = sources => JSON.stringify({title:'x', sources});
  const cite = {url:source.url, title:source.title, readScope:'full', retrievedAt:new Date(source.retrievedAt).toISOString(), publishedAt:null};
  lesson.run('les-cited', 'member-a', payload([cite]), '2026-12-11', 'a-de');
  lesson.run('les-other-edition', 'member-b', payload([{...cite, retrievedAt:'2025-01-01T00:00:00.000Z'}]), '2026-12-11', 'b-de');
  lesson.run('les-unscanned', 'member-a', payload([cite]), '2026-12-11', 'a-archived');
  lesson.run('les-broken', 'member-a', '{not json '+source.url, '2026-12-11', 'a-de');
  const before = lessonSnapshot(sql);
  const result = await runWeeklyKnowledgeMaintenance(db, sunday, clock(sunday));
  const entry = byFamily(result.receipt)['german-daily-practice'].citations.find(row => row.id === german);
  assert.deepEqual([entry.savedLessons, entry.savedLessonNotebooks, entry.savedLessonIds], [1, 1, ['les-cited']]);
  assert.equal(result.receipt.measures.savedLessonsCitingEditions, 1);
  assert.equal(byFamily(result.receipt)['python-control-flow'].citations[0].savedLessons, 0, 'matched without saved use');
  assert.equal(lessonSnapshot(sql), before);
});

test('only typed, allowlisted, fresh catalog editions are recorded; the built-in stays as before', async t => {
  noFetch(t);
  const now = new Date('2026-12-13T03:10:00Z');
  const policy = weeklyFamilies['python-control-flow'];
  assert.deepEqual(checkEdition('python-control-flow-r1', policy, now), {ok:true, refreshDue:false});
  assert.equal(checkEdition('python-control-flow-r1', {...policy, host:'evil.example'}, now).reason, 'host-not-allowlisted');
  assert.equal(checkEdition('unknown-paper-r1', policy, now).reason, 'not-in-reviewed-catalog');
  assert.equal(checkEdition('toString', policy, now).reason, 'not-in-reviewed-catalog');
  assert.equal(checkEdition('python-control-flow-r1', undefined, now).reason, 'no-family-policy');
  assert.equal(checkEdition('python-control-flow-r1', {...policy, maxAgeDays:0}, now).reason, 'no-freshness-policy');
  assert.equal(checkEdition('python-control-flow-r1', policy, new Date('2026-12-01T00:00:00Z')).reason, 'retrieved-in-future');
  assert.equal(checkEdition('python-control-flow-r1', policy, new Date('2028-01-01T00:00:00Z')).refreshDue, true);

  const {db, sql, book} = fixtures(t);
  family(book);
  const families = {...weeklyFamilies, 'python-control-flow':{...policy, host:'evil.example'}, 'german-daily-practice':{...weeklyFamilies['german-daily-practice'], maxAgeDays:1}};
  delete families['mandarin-hsk-one'];
  const result = await runWeeklyKnowledgeMaintenance(db, sunday, {families, now:() => now});
  assert.equal(result.status, 'verified', 'an accurate check is recorded even when nothing can be adopted');
  const states = byFamily(result.receipt);
  assert.deepEqual([states['python-control-flow'].state, states['python-control-flow'].reason], ['invalid', 'host-not-allowlisted']);
  assert.deepEqual([states['german-daily-practice'].state, states['german-daily-practice'].refreshDue], ['refresh-due', true]);
  assert.deepEqual([states['mandarin-hsk-one'].state, states['mandarin-hsk-one'].reason], ['invalid', 'no-family-policy']);
  assert.deepEqual(editionRows(sql), []);
  assert.ok((await contextExcerpt(db, {subjectId:'a-de', learnerId:'member-a', query:query.de}))?.notes.length,
    'with nothing recorded, the built-in edition keeps serving');
});

test('trust gates: pause writes nothing; foreign drafts and rows are never adopted or served', async t => {
  noFetch(t);
  const {db, sql, book} = fixtures(t);
  family(book);
  const maintainer = {clientId:'knowledge-maintainer'};
  const draft = await stage(db, maintainer, 'Unreviewed source draft');
  await upsertSource(db, maintainer, {versionId:draft.id, clientChangeId:'unknown-doc', links:[{topicKey:'de-cefr'}],
    source:{url:'https://example.org/unknown', title:'Unknown', publisher:'Unknown', sourceType:'web', retrievedAt:'2026-12-10T00:00:00Z', readScope:'full', language:'de'},
    notes:[{heading:'Unknown note', body:'Unreviewed text'}]});
  sql.exec("INSERT INTO reviewed_public_source_control(id,paused,acted_by,acted_at) VALUES(1,1,'owner','t')");

  const paused = await runWeeklyKnowledgeMaintenance(db, sunday, clock(sunday));
  assert.equal(paused.status, 'verified');
  assert.equal(paused.receipt.publicSourcesPaused, true);
  assert.equal(paused.receipt.measures.matchedNotebooks, 0);
  assert.equal(paused.receipt.outcomes['public-sources-paused'], 5);
  assert.equal(byFamily(paused.receipt)['german-daily-practice'].state, 'paused');
  assert.deepEqual(editionRows(sql), []);
  sql.exec("UPDATE reviewed_public_source_control SET paused=0");

  // A row this release cannot validate (unknown revision, or a known id with a
  // different typed revision) selects nothing for its family: fail closed.
  const excerpt = await contextExcerpt(db, {subjectId:'a-de', learnerId:'member-a', query:query.de});
  const forge = sql.prepare(`INSERT INTO public_reference_editions(family,edition_id,revision,topic_key,source_url,retrieved_at,version_label,adopted_week,adopted_at)
    VALUES('german-daily-practice',?,?,'de-cefr',?,?,?,'2026-12-06','t')`);
  const source = publicBundles[german].source;
  for (const [edition, revision, url, retrievedAt, label] of [
    ['german-daily-practice-r7', 7, source.url, source.retrievedAt, source.versionLabel],
    [german, 1, source.url, '2026-01-01T00:00:00Z', source.versionLabel],
    [german, 1, 'https://example.org/forged', source.retrievedAt, source.versionLabel],
  ]) {
    sql.exec('DELETE FROM public_reference_editions');
    forge.run(edition, revision, url, retrievedAt, label);
    assert.equal(await contextExcerpt(db, {subjectId:'a-de', learnerId:'member-a', query:query.de}), undefined, edition+' '+retrievedAt);
    assert.equal(guard(sql, 'a-de', 'member-a', excerpt), 0, 'a queued job citing the built-in edition is stopped');
    assert.equal(await notebookKnowledgeCoverage(db, 'member-a', 'a-de'), 'needs-public-source', 'the notebook shows the gap honestly');
    assert.ok(await contextExcerpt(db, {subjectId:'a-py', learnerId:'member-a', query:query.py}), 'other families are unaffected');
  }
  const repaired = await runWeeklyKnowledgeMaintenance(db, nextWeek(1), clock(nextWeek(1)));
  const entry = byFamily(repaired.receipt)['german-daily-practice'];
  assert.deepEqual([entry.state, entry.selectedEdition, entry.previousEdition, entry.changed], ['adopted', german, null, true]);
  assert.equal(guard(sql, 'a-de', 'member-a', excerpt), 1, 'the next Sunday restores a catalog edition');
  assert.equal(sql.prepare('SELECT status FROM knowledge_versions WHERE id=?').get(draft.id).status, 'staged', 'foreign draft left alone');
  assert.equal(sql.prepare("SELECT count(*) n FROM knowledge_versions WHERE status='active'").get().n, 0, 'nothing activated');
});

test('failed and uncertain writes are re-read on the next tick without duplicates', async t => {
  noFetch(t);
  const {db, sql, book} = fixtures(t);
  family(book);
  let mode;
  const flaky = {...db, prepare(query) {
    const statement = db.prepare(query);
    const run = statement.run.bind(statement);
    statement.run = async () => {
      if (mode === 'adoption-fails' && query.includes('INSERT INTO public_reference_editions')) { mode = 'ok'; throw new Error('D1_ERROR: network timeout'); }
      if (mode === 'adoption-lost' && query.includes('INSERT INTO public_reference_editions')) { mode = 'ok'; await run(); throw new Error('D1_ERROR: response lost'); }
      if (mode === 'receipt-fails' && query.includes('SET status=?,receipt=?')) { mode = 'ok'; throw new Error('D1_ERROR: receipt write timeout'); }
      return run();
    };
    return statement;
  }};
  const tick = async (index, next) => { mode = next; return runWeeklyKnowledgeMaintenance(flaky, later(10*index), clock(later(10*index))); };

  const failed = await tick(0, 'adoption-fails');
  assert.equal(failed.status, 'partial');
  assert.equal(byFamily(failed.receipt)['german-daily-practice'].state, 'failed');
  assert.equal(editionRows(sql).length, 2);

  const lost = await tick(1, 'adoption-lost');
  assert.equal(lost.status, 'verified', 'a committed write whose response was lost is confirmed by the fresh read');
  assert.equal(byFamily(lost.receipt)['german-daily-practice'].state, 'recorded');
  assert.equal(editionRows(sql).length, 3);
  sql.exec("UPDATE knowledge_weekly_runs SET status='partial'");

  assert.equal((await tick(2, 'receipt-fails')).status, 'failed');
  const done = await tick(3, 'ok');
  assert.equal(done.status, 'verified');
  assert.equal(done.receipt.measures.editionsRecordedThisWeek, 3, 'rows from earlier ticks are read back from D1');
  assert.equal(editionRows(sql).length, 3, 'no duplicate rows');
  assert.equal(sql.prepare('SELECT attempts FROM knowledge_weekly_runs').get().attempts, 4);
});

test('a live lease blocks a concurrent tick, a stale lease cannot write, and the attempt limit stops endless retries', async t => {
  const {db, sql, book} = fixtures(t);
  family(book);
  sql.prepare(`INSERT INTO knowledge_weekly_runs(week,scheduled_at,status,attempts,lease,created_at,started_at)
    VALUES('2026-12-13',?, 'running',1,'other',?,?)`).run(sunday.toISOString(), sunday.toISOString(), sunday.toISOString());
  assert.equal((await runWeeklyKnowledgeMaintenance(db, later(5), clock(later(5)))).status, 'skipped');
  assert.deepEqual(editionRows(sql), []);
  assert.equal((await runWeeklyKnowledgeMaintenance(db, later(20), clock(later(20)))).status, 'verified', 'stale lease is taken over');
  sql.exec(`UPDATE knowledge_weekly_runs SET status='failed',attempts=${weeklyAttemptLimit}`);
  assert.equal((await runWeeklyKnowledgeMaintenance(db, later(30), clock(later(30)))).status, 'skipped');
});

test('migration 0057 is additive: the previous schema and its readers are unchanged; rows from a newer release fail closed', async t => {
  const {db, sql, book} = fixtures(t, {weeklyEditions:false});
  family(book);
  await publishPublicBundle(db, 'rust-control-flow-r1', 'owner');
  sql.exec("INSERT INTO reviewed_public_source_grants(learner_id,approved,acted_by,acted_at) VALUES('member-a',1,'owner','t')");
  const schema = () => sql.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => ({...row}));
  const old = schema();
  const reader = async () => JSON.stringify([await knowledgePreview(db),
    sql.prepare('SELECT * FROM reviewed_public_source_subjects ORDER BY id').all(),
    sql.prepare("SELECT status,count(*) n FROM knowledge_versions GROUP BY status").all()]);
  const readBefore = await reader();
  await assert.rejects(selectedPublicEditions(db), /no such table/, 'this release needs 0057 applied first');

  sql.exec(readFileSync(new URL('../drizzle/0057_knowledge_weekly.sql', import.meta.url), 'utf8'));
  const added = schema().filter(row => !old.some(previous => previous.name === row.name));
  assert.deepEqual(added.map(row => row.name).filter(name => !name.startsWith('sqlite_')).sort(),
    ['knowledge_weekly_runs','public_reference_editions']);
  assert.deepEqual(schema().filter(row => old.some(previous => previous.name === row.name)), old, 'no table, view or trigger of the previous schema changes');
  assert.equal(await reader(), readBefore, 'previous readers (Sunday preview, stored-copy view) read the same');

  // A row written by a newer release names an edition this one does not know.
  sql.exec(`INSERT INTO public_reference_editions(family,edition_id,revision,topic_key,source_url,retrieved_at,version_label,previous_edition_id,adopted_week,adopted_at)
    VALUES('python-control-flow','python-control-flow-r2',2,'python','https://docs.python.org/3/tutorial/controlflow.html','2027-01-02T00:00:00Z','Python 3 tutorial','python-control-flow-r1','2027-01-03','t')`);
  assert.equal(await contextExcerpt(db, {subjectId:'a-py', learnerId:'member-a', query:query.py}), undefined, 'unknown edition: nothing selected');
  const back = await runWeeklyKnowledgeMaintenance(db, sunday, clock(sunday));
  const python = byFamily(back.receipt)['python-control-flow'];
  assert.deepEqual([python.state, python.selectedEdition], ['adopted', 'python-control-flow-r1'], 'after a rollback, the known edition is restored');
  assert.ok(await contextExcerpt(db, {subjectId:'a-py', learnerId:'member-a', query:query.py}));
});

test('backup and restore keep the selected edition and the receipt; an older snapshot restores to the built-in default', async t => {
  noFetch(t);
  const {db, sql, book} = fixtures(t);
  family(book);
  await runWeeklyKnowledgeMaintenance(db, sunday, clock(sunday));
  for (const table of ['public_reference_editions','knowledge_weekly_runs'])
    assert.deepEqual(backupColumns[table], sql.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name), table);
  const tables = Object.fromEntries(Object.entries(backupColumns).map(([table, columns]) => [table,
    sql.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) ? sql.prepare('SELECT '+columns.join(',')+' FROM '+table).all() : []]));
  const restored = memoryDb({through:'0056'});
  t.after(() => restored.sqlite.close());
  restored.sqlite.exec(buildRestoreSql({format:4, tables}));
  assert.deepEqual(editionRows(restored.sqlite), editionRows(sql));
  assert.equal((await latestKnowledgeWeekly(restored)).status, 'verified');
  assert.deepEqual(await selectedPublicEditions(restored), await selectedPublicEditions(db));

  const older = {format:4, tables:Object.fromEntries(Object.entries(tables).filter(([table]) => !['public_reference_editions','knowledge_weekly_runs'].includes(table)))};
  const fromOlder = memoryDb({through:'0056'});
  t.after(() => fromOlder.sqlite.close());
  fromOlder.sqlite.exec(buildRestoreSql(older));
  assert.deepEqual(editionRows(fromOlder.sqlite), []);
  assert.deepEqual(await selectedPublicEditions(fromOlder), new Set(publicSharedBundleIds.map(publicReferenceId)), 'built-in editions');
});
