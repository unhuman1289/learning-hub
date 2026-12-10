import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sha256Hex } from '../lib/auth/automation.ts';
import { memoryDb } from './d1-adapter.mjs';

const runtime = {};
globalThis.knowledgeReaderFixture = runtime;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return next('data:text/javascript,export const env=globalThis.knowledgeReaderFixture', context);
    if (specifier === 'next/headers') return next('data:text/javascript,export const headers=()=>new Headers()', context);
    try { return next(specifier, context); }
    catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(specifier + '.ts', context);
      throw error;
    }
  },
});
const route = await import('../app/api/automation/v2/[...path]/route.ts');
hooks.deregister();

function seed(db) {
  db.sqlite.exec(`
    INSERT INTO learner_settings(user_id, updated, role) VALUES ('fixture-child', 't', 'child'), ('fixture-guarded', 't', 'adult');
    INSERT INTO guardians(learner_id, guardian_id, created_by, created_at) VALUES ('fixture-guarded', 'guardian', 'fixture-adult', 't');
  `);
  const notebook = db.sqlite.prepare(`INSERT INTO subjects(id, learner_id, title, goal, template, status, sensitivity, topic_key, created_by, created_at, updated_at)
    VALUES (?, ?, ?, 'CANARY_GOAL', 'skill', ?, ?, ?, 'fixture-adult', 't', 't')`);
  const gap = db.sqlite.prepare(`INSERT INTO knowledge_gaps(id, subject_id, topic_key, question, why_missing, resolution_note, origin, priority, status, dedupe_hash, created_at)
    VALUES (?, ?, 'zh-hsk', 'CANARY_QUESTION', 'CANARY_REASON', 'CANARY_RESOLUTION', ?, ?, ?, ?, 't')`);
  for (const [id, topic, learner = 'fixture-adult', status = 'active', sensitivity = 'normal'] of [
    ['german-one', 'de-cefr'], ['german-two', 'de-cefr'], ['english', 'en-cefr'], ['chinese', 'zh-hsk'],
    ['guarded', 'de-cefr', 'fixture-guarded'], ['child', 'en-cefr', 'fixture-child'],
    ['clinical', 'zh-hsk', 'fixture-adult', 'active', 'clinical'], ['child-dev', 'zh-hsk', 'fixture-adult', 'active', 'child_dev'],
    ['paused', 'de-cefr', 'fixture-adult', 'paused'], ['setup', 'en-cefr', 'fixture-adult', 'setup'],
    ['archived', 'zh-hsk', 'fixture-adult', 'archived'], ['custom', 'custom:CANARY'],
    ['free-text', 'CANARY_FREE_TEXT'], ['near-match', 'DE-CEFR'], ['other-framework', 'python'],
  ]) {
    notebook.run(id, learner, `CANARY_TITLE_${id}`, status, sensitivity, topic);
    if (id !== 'chinese' && id !== 'german-two' && id !== 'english') gap.run(id, id, 'assess', 'high', 'open', id);
  }
  gap.run('de-in-progress', 'german-one', 'request', 'normal', 'in_progress', 'de-in-progress');
  gap.run('en-normal', 'english', 'admin', 'normal', 'open', 'en-normal');
  gap.run('de-resolved', 'german-two', 'plan', 'high', 'resolved', 'de-resolved');
  gap.run('en-wont-fix', 'english', 'plan', 'high', 'wont_fix', 'en-wont-fix');
}

test('the real preview dispatcher isolates the independent reader from legacy automation', async (t) => {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  seed(db);
  db.sqlite.exec('PRAGMA query_only = ON');
  const totalChanges = () => db.sqlite.prepare('SELECT total_changes() AS changes').get().changes;
  const initialChanges = totalChanges();
  const issuer = 'https://independent-reader-fixture.cloudflareaccess.com';
  const audience = 'legacy-app-fixture';
  const readerAudience = 'exact-knowledge-preview-app-fixture';
  const readerKey = 'synthetic-independent-reader-key-0123456789';
  const legacyKey = 'synthetic-legacy-automation-key-0123456789';
  const legacyHash = await sha256Hex(legacyKey);
  const reader = { id: 'knowledge-reader', keySha256: await sha256Hex(readerKey), accessClientId: 'independent.access' };
  const legacy = (id, scopes, filters) => ({ id, keySha256: legacyHash, accessClientId: `${id}.access`, scopes, ...filters });
  const distinct = legacy('legacy-reader', ['knowledge:read']);
  const writer = legacy('legacy-writer', ['knowledge:write']);
  const planner = legacy('legacy-planner', ['jobs:plan', 'history:read'], { learnerIds: ['fixture-adult'] });
  const collision = legacy(reader.id, ['knowledge:write']);
  const invalid = [
    legacy('mixed-scope', ['knowledge:read', 'jobs:plan']),
    legacy('learner-filter', ['knowledge:read'], { learnerIds: ['fixture-adult'] }),
    legacy('purpose-filter', ['knowledge:read'], { purposes: ['daily'] }),
    legacy('trigger-filter', ['knowledge:read'], { triggers: [] }),
  ];
  const clients = [distinct, writer, planner, ...invalid];
  const legacyConfig = JSON.stringify(clients);
  let readerBinding = JSON.stringify(reader);
  let readerReads = 0;
  let storageCalls = 0;
  let keyRequests = 0;
  let unexpectedRequests = 0;
  const pair = await generateKeyPair('RS256');
  const publicJwk = { ...await exportJWK(pair.publicKey), kid: 'independent-key', alg: 'RS256', use: 'sig' };
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url) !== issuer + '/cdn-cgi/access/certs') {
      unexpectedRequests++;
      throw new Error('Network disabled for this test');
    }
    keyRequests++;
    return Response.json({ keys: [publicJwk] });
  });
  const sign = (principal, extraClaims = {}, aud = principal === reader ? readerAudience : audience) => new SignJWT({
    type: 'app', sub: '', common_name: principal.accessClientId, ...extraClaims,
  }).setProtectedHeader({ alg: 'RS256', kid: publicJwk.kid }).setIssuer(issuer).setAudience(aud)
    .setIssuedAt().setExpirationTime('5m').sign(pair.privateKey);
  const assertions = new Map(await Promise.all(
    [reader, collision, ...clients].map(async (principal) => [principal, await sign(principal)]),
  ));
  Object.assign(runtime, {
    ACCESS_TEAM_DOMAIN: issuer, AUTOMATION_ACCESS_AUD: audience, AUTOMATION_CLIENTS: legacyConfig,
    KNOWLEDGE_READER_ACCESS_AUD: readerAudience,
    APP_ENV: 'local', ENVIRONMENT: 'local',
  });
  Object.defineProperties(runtime, {
    DB: { get() { storageCalls++; return db; } },
    KNOWLEDGE_READER_CLIENT: { get() { readerReads++; return readerBinding; } },
  });
  const preview = 'knowledge/preview';
  async function call(status, {
    endpoint = preview, path = endpoint.split('?')[0].split('/'), method = 'GET', principal = reader,
    jwt = assertions.get(principal), key = principal === reader ? readerKey : legacyKey,
    extraHeaders, dispatcher = method, readsReader = method === 'GET' && endpoint.split('?')[0] === preview,
  } = {}) {
    const headers = new Headers({ authorization: `Bearer lhk_${principal.id}_${key}`, ...extraHeaders });
    if (jwt) headers.set('cf-access-jwt-assertion', jwt);
    const request = new Request(`http://localhost/api/automation/v2/${endpoint}`, {
      method, headers, body: ['POST', 'PUT'].includes(method) ? 'invalid JSON canary' : undefined,
    });
    const beforeStorage = storageCalls;
    const beforeReader = readerReads;
    const response = await route[dispatcher](request, { params: Promise.resolve({ path }) });
    const label = `${method} ${endpoint} as ${principal.accessClientId}`;
    assert.equal(response.status, status, label);
    assert.equal(readerReads - beforeReader, Number(readsReader), label);
    if (status === 200) assert.ok(storageCalls > beforeStorage, label);
    else assert.equal(storageCalls, beforeStorage, label);
    assert.equal(request.bodyUsed, false, label);
    return response;
  }

  const response = await call(200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { topics: [
    { topic: 'de-cefr', notebooks: 2, open_gaps: 2, high_gaps: 1 },
    { topic: 'en-cefr', notebooks: 1, open_gaps: 1, high_gaps: 0 },
    { topic: 'zh-hsk', notebooks: 1, open_gaps: 0, high_gaps: 0 },
  ] });
  await call(401, { jwt: '' }); // localhost with both local flags set
  await call(401, { jwt: await sign({ accessClientId: 'unknown.access' },{},readerAudience) });
  await call(401, { jwt: await sign(reader,{},audience) }); // same reader ID, wrong signed app
  await call(401, { jwt: await sign(reader,{},[readerAudience,audience]) });
  await call(200, { jwt: await sign(reader,{},[readerAudience]) });
  await call(401, { jwt: assertions.get(distinct) });
  await call(401, { key: legacyKey });
  await call(401, { jwt: await sign(reader, { service_token_status: false }) });
  await call(400, { endpoint: `${preview}?topic=de-cefr` });
  await call(400, { extraHeaders: { 'Content-Length': '8' } });
  await call(400, { extraHeaders: { 'Transfer-Encoding': 'chunked' } });
  await call(401, { endpoint: `${preview}?`, jwt: '' });
  for (const method of ['POST', 'PUT', 'HEAD']) {
    await call(405, { method, dispatcher: method === 'HEAD' ? 'GET' : method, jwt: '' });
  }

  const job = 'jobs/job_' + '1'.repeat(20);
  const offRoute = [
    ...['knowledge/inventory', 'knowledge/gaps', 'knowledge/search', 'knowledge/history', 'schema',
      'history/fixture-adult', 'status/fixture-adult', job, `${job}/context`, `${job}/attachments/a`,
      `${preview}/extra`].map((endpoint) => ({ endpoint })),
    { endpoint: `${preview}/`, path: ['knowledge', 'preview'] },
    { endpoint: 'knowledge/%70review', path: ['knowledge', 'preview'] },
    ...['knowledge/versions', 'knowledge/sources/upsert', 'knowledge/sources/deprecate', 'knowledge/probes',
      'knowledge/rollback', 'knowledge/gaps/resolve', 'knowledge/versions/draft/activate',
      'jobs/lease', `${job}/result`, `${job}/heartbeat`, `${job}/fail`].map((endpoint) => ({ method: 'POST', endpoint })),
    { method: 'PUT', endpoint: `${job}/audio/a` },
  ];
  for (const request of offRoute) await call(401, request);

  const writerRequest = { endpoint: 'knowledge/gaps', principal: writer };
  const plannerRequest = { endpoint: 'schema', principal: planner, jwt: '' };
  await call(200, { principal: distinct });
  // An edge app targeting the exact route would mint its different audience;
  // the old credential pair must not silently authenticate with that assertion.
  await call(401, { principal: distinct, jwt: await sign(distinct,{},readerAudience) });
  await call(200, writerRequest);
  await call(200, plannerRequest);
  for (const principal of invalid) await call(403, { principal });

  runtime.AUTOMATION_CLIENTS = JSON.stringify([...clients, collision]);
  await call(401, { principal: collision });
  await call(200, { principal: collision, endpoint: 'knowledge/gaps' });
  await call(401, { endpoint: 'knowledge/gaps' });
  await call(200);

  runtime.AUTOMATION_CLIENTS = legacyConfig;
  for (const malformed of ['', '[]', JSON.stringify([reader]), '{', 'null', 'true',
    ...[{ scopes: ['knowledge:read'] }, { learnerIds: [] }, { purposes: [] }, { triggers: [] },
      { id: 'planner' }, { id: 'knowledge-reader-' }, { keySha256: 'A'.repeat(64) },
      { accessClientId: undefined }, { accessClientId: 'short' }].map((override) => JSON.stringify({ ...reader, ...override }))]) {
    readerBinding = malformed;
    await call(503);
    await call(200, { principal: distinct });
    await call(405, { method: 'POST' });
    await call(200, writerRequest);
    await call(200, plannerRequest);
  }

  readerBinding = JSON.stringify({ ...reader, id: 'knowledge-reader-v2' });
  const rotated = { ...reader, id: 'knowledge-reader-v2' };
  await call(200, { principal: rotated, key: readerKey, jwt: assertions.get(reader) });
  await call(401);
  readerBinding = JSON.stringify(reader);
  for (const broken of [undefined, '{', JSON.stringify([legacy('bad-scope', ['knowledge:admin'])])]) {
    runtime.AUTOMATION_CLIENTS = broken;
    await call(200);
    await call(503, { principal: distinct });
    for (const request of offRoute) await call(503, request);
    readerBinding = undefined;
    await call(503);
    readerBinding = JSON.stringify(reader);
  }

  runtime.AUTOMATION_CLIENTS = legacyConfig;
  delete runtime.ACCESS_TEAM_DOMAIN;
  await call(503);
  runtime.ACCESS_TEAM_DOMAIN = issuer;
  delete runtime.AUTOMATION_ACCESS_AUD;
  await call(200); // The specific app does not depend on the broad audience.
  await call(503,{ principal:distinct });
  runtime.AUTOMATION_ACCESS_AUD = audience;
  for (const brokenAudience of [undefined, '', '  ', audience]) {
    runtime.KNOWLEDGE_READER_ACCESS_AUD = brokenAudience;
    await call(503);
    await call(200,{ principal:distinct });
    await call(200,writerRequest);
    await call(200,plannerRequest);
  }
  runtime.KNOWLEDGE_READER_ACCESS_AUD = readerAudience;

  readerBinding = undefined;
  await call(401);
  await call(200, { principal: distinct });
  await call(200, writerRequest);
  await call(200, plannerRequest);

  assert.equal(keyRequests, 1);
  assert.equal(unexpectedRequests, 0);
  assert.equal(totalChanges(), initialChanges);
});
