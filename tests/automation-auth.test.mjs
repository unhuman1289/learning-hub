import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { authorizeAutomation, configuredAutomationClients, sha256Hex, verifyAccessAssertion } from '../lib/auth/automation.ts';

const issuer = 'https://unhuman-lab.cloudflareaccess.com';
const audience = 'test-app-audience';
const accessClientId = 'a1b2c3d4e5f6.access';
const now = Math.floor(Date.now() / 1000);

async function setup() {
  const pair = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(pair.publicKey);
  const keyResolver = createLocalJWKSet({ keys: [{ ...publicJwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] });
  const sign = async (claims = {}) => new SignJWT({
    type: 'app', sub: '', common_name: accessClientId,
    ...(claims.payload ?? {}),
  })
    .setProtectedHeader({ alg: 'RS256', kid: claims.kid ?? 'test-key', typ: 'JWT' })
    .setIssuer(claims.issuer ?? issuer)
    .setAudience(claims.audience ?? audience)
    .setIssuedAt(claims.iat ?? now)
    .setExpirationTime(claims.exp ?? now + 60)
    .sign(pair.privateKey);
  return { keyResolver, sign };
}

test('Cloudflare Access JWT requires signature, issuer, audience, service-token claims and client ID', async () => {
  const { keyResolver, sign } = await setup();
  const valid = await sign();
  assert.equal(await verifyAccessAssertion(valid, { issuer, audience, clientId: accessClientId }, keyResolver, now), true);
  assert.equal(await verifyAccessAssertion(await sign({ audience: 'other-app' }), { issuer, audience, clientId: accessClientId }, keyResolver, now), false);
  assert.equal(await verifyAccessAssertion(await sign({ issuer: 'https://wrong.cloudflareaccess.com' }), { issuer, audience, clientId: accessClientId }, keyResolver, now), false);
  assert.equal(await verifyAccessAssertion(await sign({ payload: { common_name: 'other-client.access' } }), { issuer, audience, clientId: accessClientId }, keyResolver, now), false);
  assert.equal(await verifyAccessAssertion(await sign({ payload: { service_token_status: false } }), { issuer, audience, clientId: accessClientId }, keyResolver, now), false);
  assert.equal(await verifyAccessAssertion(await sign({ payload: { sub: 'browser-user' } }), { issuer, audience, clientId: accessClientId }, keyResolver, now), false);
  assert.equal(await verifyAccessAssertion(await sign({ payload: { type: 'org' } }), { issuer, audience, clientId: accessClientId }, keyResolver, now), false);
  assert.equal(await verifyAccessAssertion(await sign({ exp: now - 1 }), { issuer, audience, clientId: accessClientId }, keyResolver, now), false);
  assert.equal(await verifyAccessAssertion(await sign({ kid: 'unknown-key' }), { issuer, audience, clientId: accessClientId }, keyResolver, now), false);
});

test('automation credentials require both the scoped bearer key and matching Access assertion', async () => {
  const { keyResolver, sign } = await setup();
  const secret = 'runner-secret-with-safe-randomness-0123456789';
  const env = {
    ACCESS_TEAM_DOMAIN: issuer,
    AUTOMATION_ACCESS_AUD: audience,
    AUTOMATION_CLIENTS: JSON.stringify([{ id: 'test-runner', keySha256: await sha256Hex(secret), scopes: ['jobs:plan', 'history:read'], accessClientId }]),
  };
  const assertion = await sign();
  const request = (bearer = `Bearer lhk_test-runner_${secret}`, jwt = assertion) => new Request('https://learn-staging.unhuman.cc/api/automation/v2/jobs/lease', {
    method: 'POST', headers: { authorization: bearer, 'cf-access-jwt-assertion': jwt },
  });

  const allowed = await authorizeAutomation(request(), env, 'jobs:plan', keyResolver);
  assert.equal('client' in allowed && allowed.client.id, 'test-runner');
  const oldAssessor = { ...env, ASSESSOR_CLIENT: JSON.stringify({id:'retired', keySha256:await sha256Hex(secret), accessClientId, scopes:['jobs:assess']}) };
  const stillAllowed = await authorizeAutomation(request(), oldAssessor, 'jobs:plan', keyResolver);
  assert.equal('client' in stillAllowed && stillAllowed.client.id, 'test-runner');
  const retired = await authorizeAutomation(request(`Bearer lhk_retired_${secret}`), oldAssessor, 'jobs:assess', keyResolver);
  assert.equal('response' in retired && retired.response.status, 401);
  const missingScope = await authorizeAutomation(request(), env, 'jobs:assess', keyResolver);
  assert.equal('response' in missingScope && missingScope.response.status, 403);
  const badBearer = await authorizeAutomation(request('Bearer lhk_test-runner_wrong-key-0000000000000000000000000000'), env, 'jobs:plan', keyResolver);
  assert.equal('response' in badBearer && badBearer.response.status, 401);
  const missingAccess = await authorizeAutomation(request(`Bearer lhk_test-runner_${secret}`, ''), env, 'jobs:plan', keyResolver);
  assert.equal('response' in missingAccess && missingAccess.response.status, 401);
  const unconfigured = await authorizeAutomation(request(), { ...env, AUTOMATION_CLIENTS: undefined }, 'jobs:plan', keyResolver);
  assert.equal('response' in unconfigured && unconfigured.response.status, 503);
});

test('automation clients use the configured list',()=>{
 const planner={id:'planner',keySha256:'a'.repeat(64),accessClientId:'token-1234.access',scopes:['jobs:plan']};
 const bindings={AUTOMATION_CLIENTS:JSON.stringify([planner])};
 assert.deepEqual(configuredAutomationClients(bindings)[0].scopes,['jobs:plan']);assert.equal(configuredAutomationClients(bindings).length,1);
});

test('the independent Knowledge reader is absent from legacy automation auth for every scope', async () => {
  const { keyResolver, sign } = await setup();
  const secret = 'synthetic-knowledge-reader-secret-0123456789';
  const reader = { id: 'knowledge-reader', keySha256: await sha256Hex(secret), accessClientId };
  const planner = { ...reader, id: 'fixture-planner', scopes: ['jobs:plan'] };
  const bindings = {
    ACCESS_TEAM_DOMAIN: issuer,
    AUTOMATION_ACCESS_AUD: audience,
    AUTOMATION_CLIENTS: JSON.stringify([planner]),
    KNOWLEDGE_READER_CLIENT: JSON.stringify(reader),
  };
  assert.deepEqual(configuredAutomationClients(bindings).map(({ id, scopes }) => ({ id, scopes })), [
    { id: planner.id, scopes: planner.scopes },
  ]);
  const request = new Request('https://fixture.invalid/api/automation/v2/schema', {
    headers: {
      authorization: `Bearer lhk_${reader.id}_${secret}`,
      'cf-access-jwt-assertion': await sign(),
    },
  });
  for (const scope of ['runs:create', 'context:read', 'result:write', 'jobs:plan', 'jobs:assess',
    'attachments:read', 'history:read', 'knowledge:write', 'knowledge:read']) {
    const result = await authorizeAutomation(request, bindings, scope, keyResolver);
    assert.equal('response' in result && result.response.status, 401, scope);
  }
});
