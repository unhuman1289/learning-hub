import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { configuredAutomationClients, sha256Hex } from '../lib/auth/automation.ts';
import { memoryDb } from './d1-adapter.mjs';

const runtime = {};
globalThis.knowledgePreviewFixture = runtime;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return next('data:text/javascript,export const env=globalThis.knowledgePreviewFixture', context);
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

const base = '/api/automation/v2/';
const preview = 'knowledge/preview';
const issuer = 'https://knowledge-fixture.cloudflareaccess.com';
const audience = 'preview-fixture';
const key = 'synthetic-preview-bearer-' + 'x'.repeat(32);
const keySha256 = await sha256Hex(key);
const client = (id, scopes, filters) => ({ id, scopes, keySha256, accessClientId: `${id}.access`, ...filters });
const read = client('fixture-reader', ['knowledge:read']);
const write = client('fixture-writer', ['knowledge:write']);
const jobs = client('fixture-planner', ['jobs:plan', 'history:read'], { learnerIds: ['fixture-adult'] });
const invalidReaders = [
  client('mixed-scope', ['knowledge:read', 'jobs:plan']),
  client('duplicate-scope', ['knowledge:read', 'knowledge:read']),
  client('learner-filter', ['knowledge:read'], { learnerIds: ['fixture-adult'] }),
  client('purpose-filter', ['knowledge:read'], { purposes: ['daily'] }),
  client('trigger-filter', ['knowledge:read'], { triggers: [] }),
];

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

test('real automation dispatcher serves only the exact, dedicated Knowledge preview', async (t) => {
  const db = memoryDb();
  t.after(() => db.sqlite.close());
  seed(db);
  db.sqlite.exec('PRAGMA query_only = ON');
  const totalChanges = () => db.sqlite.prepare('SELECT total_changes() AS changes').get().changes;
  const initialChanges = totalChanges();
  let storageCalls = 0;
  let keyRequests = 0;
  let unexpectedRequests = 0;
  const pair = await generateKeyPair('RS256');
  const publicJwk = { ...await exportJWK(pair.publicKey), kid: 'preview-key', alg: 'RS256', use: 'sig' };
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url) !== issuer + '/cdn-cgi/access/certs') {
      unexpectedRequests++;
      throw new Error('Network disabled for this test');
    }
    keyRequests++;
    return Response.json({ keys: [publicJwk] });
  });
  const sign = (principal) => new SignJWT({ type: 'app', sub: '', common_name: principal.accessClientId })
    .setProtectedHeader({ alg: 'RS256', kid: publicJwk.kid }).setIssuer(issuer).setAudience(audience)
    .setIssuedAt().setExpirationTime('5m').sign(pair.privateKey);
  const clients = [read, write, jobs, ...invalidReaders];
  Object.assign(runtime, {
    ACCESS_TEAM_DOMAIN: issuer, AUTOMATION_ACCESS_AUD: audience,
    AUTOMATION_CLIENTS: JSON.stringify(clients), APP_ENV: 'local', ENVIRONMENT: 'local',
  });
  Object.defineProperty(runtime, 'DB', { get() { storageCalls++; return db; } });
  const assertions = new Map(await Promise.all(clients.map(async (principal) => [principal, await sign(principal)])));
  const readerJwt = assertions.get(read);

  async function call(status, {
    method = 'GET', endpoint = preview, path = endpoint.split('?')[0].split('/'), principal = read,
    jwt = assertions.get(principal), bearer = `Bearer lhk_${principal.id}_${key}`, extraHeaders, dispatcher = method,
  } = {}) {
    const request = new Request(`http://localhost${base}${endpoint}`, {
      method,
      body: ['POST', 'PUT'].includes(method) ? 'invalid JSON canary' : undefined,
      headers: { authorization: bearer, 'cf-access-jwt-assertion': jwt, ...extraHeaders },
    });
    const before = storageCalls;
    const response = await route[dispatcher](request, { params: Promise.resolve({ path }) });
    assert.equal(response.status, status, `${method} ${endpoint} as ${principal.id}`);
    if (status === 200) assert.ok(storageCalls > before);
    else assert.equal(storageCalls, before);
    assert.equal(request.bodyUsed, false);
    return response;
  }

  const response = await call(200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { topics: [
    { topic: 'de-cefr', notebooks: 2, open_gaps: 2, high_gaps: 1 },
    { topic: 'en-cefr', notebooks: 1, open_gaps: 1, high_gaps: 0 },
    { topic: 'zh-hsk', notebooks: 1, open_gaps: 0, high_gaps: 0 },
  ] });
  await call(401, { jwt: '' });
  await call(401, { bearer: '' });
  await call(401, { bearer: `Bearer lhk_${read.id}_${'z'.repeat(32)}` });
  await call(401, { jwt: assertions.get(write) });
  await call(403, { principal: write });
  await call(403, { principal: jobs });
  for (const principal of invalidReaders) await call(403, { principal });
  await call(400, { endpoint: `${preview}?topic=de-cefr` });
  await call(400, { endpoint: `${preview}?` });
  await call(400, { extraHeaders: { 'Content-Length': '8' } });
  await call(400, { extraHeaders: { 'Transfer-Encoding': 'chunked' } });
  await call(403, { endpoint: `${preview}/extra` });
  await call(403, { endpoint: `${preview}/`, path: ['knowledge', 'preview'] });
  await call(403, { endpoint: 'knowledge/%70review', path: ['knowledge', 'preview'] });

  for (const method of ['POST', 'PUT']) await call(405, { method });
  // The framework dispatches HEAD to GET with the original method. Its
  // automatic OPTIONS preflight is an empty 204 outside the API handler.
  await call(405, { method: 'HEAD', dispatcher: 'GET' });
  assert.equal(route.HEAD, undefined);
  assert.equal(route.OPTIONS, undefined);
  assert.equal(route.PATCH, undefined);
  assert.equal(route.DELETE, undefined);

  const job = 'jobs/job_' + '1'.repeat(20);
  for (const endpoint of ['knowledge/inventory', 'knowledge/gaps', 'knowledge/search', 'knowledge/history',
    'history/fixture-adult', 'status/fixture-adult', 'schema', job, `${job}/context`, `${job}/attachments/a`]) {
    await call(403, { endpoint });
  }
  for (const endpoint of ['knowledge/versions', 'knowledge/sources/upsert', 'knowledge/sources/deprecate',
    'knowledge/probes', 'knowledge/rollback', 'knowledge/gaps/resolve', 'knowledge/versions/draft/activate',
    'jobs/lease', `${job}/result`, `${job}/heartbeat`, `${job}/fail`]) {
    await call(403, { method: 'POST', endpoint });
  }
  await call(403, { method: 'PUT', endpoint: `${job}/audio/a` });

  await call(200, { principal: write, endpoint: 'knowledge/gaps' });
  await call(200, { principal: jobs, endpoint: 'schema', jwt: '' });
  assert.deepEqual(configuredAutomationClients(runtime).map(({ scopes }) => scopes), clients.map(({ scopes }) => scopes));
  runtime.AUTOMATION_CLIENTS = JSON.stringify([...clients, client('unknown-scope', ['knowledge:admin'])]);
  assert.equal(configuredAutomationClients(runtime), null);
  await call(503, { jwt: readerJwt });
  await call(503, { principal: jobs, endpoint: 'schema', jwt: '' });
  assert.equal(keyRequests, 1);
  assert.equal(unexpectedRequests, 0);
  assert.equal(totalChanges(), initialChanges);
});
