import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const apiRoot = fileURLToPath(new URL('../app/api/', import.meta.url));
function routeFiles(directory = apiRoot) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? routeFiles(path) : entry.name === 'route.ts' ? [path] : [];
  });
}

test('every standalone API route is authenticated or explicitly public/disabled', () => {
  const publicRoutes = new Set(['auth/[...all]/route.ts', 'health/route.ts']);
  // Profile choice exists only behind the household gate (lib/household.ts), which runs before the app on every request.
  const householdRoutes = new Set(['profiles/route.ts']);
  const serviceRoutes = new Set(['automation/v2/[...path]/route.ts']);
  const files = routeFiles();
  assert.ok(files.length > 0);

  for (const file of files) {
    const name = relative(apiRoot, file).replaceAll('\\', '/');
    const source = readFileSync(file, 'utf8');
    if (publicRoutes.has(name)) continue;
    if (householdRoutes.has(name)) {
      assert.equal((source.match(/if \(!householdMode\(env\)\)/g) ?? []).length, 2, `${name} must not exist without the household gate`);
      continue;
    }
    if (name === 'profiles/route.ts') {
      assert.match(source, /householdMode\(env\)/);
      const worker = readFileSync(new URL('../build/worker.ts', import.meta.url), 'utf8');
      assert.match(worker, /await householdGuard\(request, env\)/);
      assert.ok(worker.indexOf('await householdGuard(request, env)') < worker.indexOf('return tutorSprite(request, env.UPLOADS)'));
      continue;
    }
    if (serviceRoutes.has(name)) {
      assert.equal((source.match(/authorizeKnowledgePreview\(req,\s*env\)/g) ?? []).length, 1);
      assert.match(source, /authorizeAutomation\(req,\s*env,\s*'jobs:plan'\)/);
      assert.match(source, /leasedJob\(db,\s*client,\s*id,\s*token\)/);
      continue;
    }
    assert.match(source, /getHubUser\s*\(/, `${name} must derive identity from an active Hub session`);
  }
});

test('only preview auth reads the independent Knowledge reader binding', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const sourceRoots = ['app', 'build', 'components', 'db', 'examples', 'integrations', 'lib', 'public', 'scripts', 'vendor'];
  const files = [
    ...readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name),
    ...sourceRoots.flatMap((directory) => readdirSync(join(root, directory), { recursive: true })
      .map((file) => join(directory, file))),
  ];
  for (const file of files.filter((name) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name))) {
    if (['lib/auth/automation.ts', 'cloudflare-env.d.ts'].includes(file)) continue;
    const source = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(source, /\bKNOWLEDGE_READER_(?:CLIENT|ACCESS_AUD)\b/, file);
    if (file !== join('app', 'api', 'automation', 'v2', '[...path]', 'route.ts')) {
      assert.doesNotMatch(source, /\bauthorizeKnowledgePreview\b/, file);
    }
  }
});

test('standalone authentication never trusts Sites identity headers', () => {
  const source = [
    readFileSync(new URL('../lib/auth/session.ts', import.meta.url), 'utf8'),
    readFileSync(new URL('../lib/auth/runtime.ts', import.meta.url), 'utf8'),
    ...routeFiles().map((file) => readFileSync(file, 'utf8')),
  ].join('\n');
  assert.doesNotMatch(source, /oai-authenticated-user-/i);
  assert.doesNotMatch(source, /getChatGPTUser/);
});

test('the daily read API scopes lessons to the session user or a learner they may read', () => {
  const route = readFileSync(new URL('../app/api/daily/route.ts', import.meta.url), 'utf8');
  assert.match(route, /resolveLearner\(db,user,req,'read_work'\)/);
  assert.match(route, /const admin = user\.role === 'admin' && learnerId === user\.id/);
  assert.match(route, /readCurrentV2\(db, learnerId\)/);
  assert.match(route, /admin \? readBackupStatus\(db\)/);
  assert.doesNotMatch(route, /export async function (POST|PUT|PATCH|DELETE)/, 'lesson writes go through the v2 lesson API');
});
