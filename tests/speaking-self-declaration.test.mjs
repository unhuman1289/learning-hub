import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { getDeclarationContext } from '../lib/speaking/self-declaration-context.ts';
import { readDeclaration } from '../lib/speaking/self-declaration.ts';
import { declarationSubject, DECLARATION_SUBJECT_HEADER } from '../lib/speaking/self-declaration-protocol.ts';

const origin = 'https://local-fixture.invalid';
const path = '/api/me/speaking-declaration';
const fixtureSecret = 'test-secret-placeholder-bytes-00000000000000000000000';
const A = 'prf_00000000000000000001', B = 'prf_00000000000000000002', C = 'fixture-child', G = 'fixture-guardian', X = 'fixture-hidden';
const wrapper = `
import * as declaration from './app/api/me/speaking-declaration/route.ts';
import * as profiles from './app/api/profiles/route.ts';
export default { fetch(request) {
  const handlers = new URL(request.url).pathname === '/api/profiles' ? profiles : declaration;
  return handlers[request.method](request);
}};
`;
const bundle = await build({
  stdin: { contents: wrapper, resolveDir: new URL('..', import.meta.url).pathname, loader: 'js' },
  bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['cloudflare:workers'],
  plugins: [{ name: 'only-household-request-context', setup(build) {
    build.onResolve({ filter: /^(next\/headers|\.\/runtime)$/ }, ({ path, importer }) =>
      path === 'next/headers' || importer.endsWith('/lib/auth/session.ts') ? { path, namespace: 'not-used' } : undefined);
    build.onLoad({ filter: /.*/, namespace: 'not-used' }, () => ({
      contents: "export function headers(){throw Error('direct Request headers required')};export function getHubAuth(){throw Error('account auth is not part of this fixture')}",
    }));
  }}],
});
const migration = readFileSync(new URL('../drizzle/0053_speaking_self_declarations.sql', import.meta.url), 'utf8');
const schema = `
CREATE TABLE user(id TEXT PRIMARY KEY, name TEXT, email TEXT, status TEXT, created_at INTEGER, role TEXT);
CREATE TABLE learner_settings(user_id TEXT PRIMARY KEY, display_name TEXT, avatar TEXT, role TEXT);
CREATE TABLE guardians(guardian_id TEXT, learner_id TEXT);
CREATE TABLE household_settings(id INTEGER PRIMARY KEY, manage_pin_sha256 TEXT);
INSERT INTO user VALUES
 ('${A}','Fixture One','profile+${A}@local.invalid','active',0,'learner'),
 ('${B}','Fixture Two','profile+${B}@local.invalid','active',0,'learner'),
 ('${C}','Fixture Child','local-c@fixture.invalid','active',0,'learner'),
 ('${G}','Fixture Guardian','local-g@fixture.invalid','active',0,'guardian'),
 ('${X}','Fixture Hidden','local-x@fixture.invalid','active',0,'learner');
INSERT INTO learner_settings VALUES ('${C}',NULL,NULL,'child'),('${G}',NULL,NULL,'adult');
`;
const cookieName = 'lh_speaking_form';
async function fixture(t, gate = 'access') {
  const mf = new Miniflare({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-05-15',
    d1Databases: { DB: 'fixture-declaration' },
    bindings: {
      HOUSEHOLD_GATE: gate, PROFILE_COOKIE_SECRET: fixtureSecret,
      HOUSEHOLD_LEGACY_PROFILE_IDS: [C,G].join(','), APP_ORIGIN: origin,
    },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  for (const sql of (schema + migration.replace(/^--.*$/gm,'')).split(';').filter(s=>s.trim())) await db.exec(sql.trim().replaceAll('\n',' '));
  const cookies = new Map();
  function jar() { return Array.from(cookies, ([key,value]) => key + '=' + value).join('; '); }
  async function send(url, method='GET', profile=A, body, options={}) {
    const headers = {
      cookie: jar(), [DECLARATION_SUBJECT_HEADER]: await declarationSubject(profile),
      ...(method === 'POST' && { origin, 'content-type':'application/json' }), ...options.headers,
    };
    return mf.dispatchFetch(origin + url, {
      method, headers, ...(body !== undefined ? {body: typeof body === 'string' ? body : JSON.stringify(body)} : {}),
    });
  }
  async function profile(action, id) {
    const response = await send('/api/profiles','POST',A,{action,...(id && {id})});
    if (response.ok) for (const entry of response.headers.getSetCookie()) {
      const first=entry.split(';')[0], k=first.slice(0,first.indexOf('=')), value=first.slice(first.indexOf('=')+1);
      if (value) cookies.set(k,value); else cookies.delete(k);
    }
    return response;
  }
  return {
    jar, db, profile,
    send,
    get: (profileId=A) => send(path,'GET',profileId),
    save: (action,token,profileId=A,options={}) => send(path,'POST',profileId,{action,token}, options),
    rows: async () => (await db.prepare('SELECT * FROM speaking_self_declarations ORDER BY profile_id,revision').all()).results,
  };
}
async function status(f, profile = A) {
  const response = await f.get(profile);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  const raw = await response.text();
  assert.ok(!raw.includes(profile),"status and action tokens must not expose the selected id");
  return JSON.parse(raw);
}

test('self declaration append-only CAS; two tabs and action replay are denied in both directions', async t => {
  const f = await fixture(t);
  const selected = await f.profile('select',A);
  const cookie = selected.headers.getSetCookie().find(c=>c.startsWith(cookieName+'='));
  assert.match(cookie,/Path=\/api; HttpOnly; SameSite=Strict; Max-Age=1800; Secure/);
  const left = await status(f), right = await status(f);
  assert.notEqual(left.declare,right.declare);
  assert.equal(left.recorded,false);
  const writes = await Promise.all([f.save('declare',left.declare),f.save('declare',right.declare)]);
  assert.deepEqual(writes.map(r=>r.status).sort(),[200,409]);
  const withdrawal=(await status(f)).withdraw;
  assert.equal((await f.save('withdraw',withdrawal)).status,200);
  assert.equal((await f.save('declare',left.declare)).status,409);
  assert.equal((await f.save('declare',right.declare)).status,409);
  const fresh=(await status(f)).declare;
  assert.equal((await f.save('declare',fresh)).status,200);
  assert.equal((await f.save('withdraw',withdrawal)).status,409);
  const rows=await f.rows();
  assert.deepEqual(rows.map(row=>[row.profile_id,row.revision,row.action]),[[A,1,'declare'],[A,2,'withdraw'],[A,3,'declare']]);
  assert.deepEqual(Object.keys(rows[0]).sort(),['acted_at','action','action_digest','notice_hash','notice_version','profile_id','revision']);
  assert.ok(rows.every(row=>row.notice_hash.length===64 && row.action_digest.length===64));
});

test('first delivery after A→B or A→B→A denies even if complete old cookies are replayed', async t => {
  const f=await fixture(t);
  await f.profile('select',A);
  const original=await status(f), oldJar=f.jar();
  await f.profile('select',B);
  assert.equal((await f.get(A)).status,409);
  assert.equal((await f.save('declare',original.declare,B)).status,409);
  assert.equal((await f.save('declare',original.declare,A,{headers:{cookie:oldJar}})).status,409);
  await f.profile('select',A);
  assert.notEqual(f.jar(),oldJar);
  assert.equal((await f.save('declare',original.declare,A)).status,409);
  assert.equal((await f.save('declare',original.declare,A,{headers:{cookie:oldJar}})).status,409);
  assert.deepEqual(await f.rows(),[]);
  assert.equal((await f.save('declare',(await status(f)).declare)).status,200);
});

test('manage/leave and reselect invalidate old action context; legacy guardian and child cannot declare', async t => {
  const f=await fixture(t);
  await f.profile('select',A);
  const old=await status(f), oldJar=f.jar();
  assert.equal((await f.profile('manage')).status,200);
  assert.equal((await f.get()).status,403);
  assert.equal((await f.save('declare',old.declare,A,{headers:{cookie:oldJar}})).status,409);
  await f.profile('unmanage');
  assert.equal((await f.save('declare',old.declare)).status,409);
  const fresh=await status(f);
  assert.ok(fresh.declare);
  await f.profile('leave');
  assert.equal((await f.get()).status,403);
  await f.profile('select',A);
  assert.equal((await f.save('declare',fresh.declare)).status,409);
  for (const id of [C,G]) {
    assert.equal((await f.profile('select',id)).status,200);
    const denied=await status(f,id);
    assert.equal(denied.blocked,true);
    assert.equal(denied.declare,null);
    assert.equal((await f.save('declare',fresh.declare,id)).status,409);
  }
  assert.equal((await f.profile('select',X)).status,404);
  assert.deepEqual(await f.rows(),[]);
});

test('database role and guardian conflict are rechecked when writing; own withdrawal works after either conflict', async t => {
  const f = await fixture(t);
  await f.profile('select',A);
  const pending=(await status(f)).declare;
  await f.db.prepare('INSERT INTO guardians(guardian_id,learner_id) VALUES(?,?)').bind(B,A).run();
  assert.equal((await f.save('declare',pending)).status,409);
  assert.equal((await status(f)).declare,null);
  await f.db.prepare('DELETE FROM guardians').run();
  assert.equal((await f.save('declare',(await status(f)).declare)).status,200);
  const withdraw=(await status(f)).withdraw;
  await f.db.prepare("INSERT INTO learner_settings(user_id,role) VALUES(?,'child')").bind(A).run();
  assert.equal((await status(f)).blocked,true);
  assert.equal((await f.save('withdraw',withdraw)).status,200);
  assert.equal((await status(f)).withdraw,null);
  await f.db.prepare('DELETE FROM learner_settings').run();
  assert.equal((await f.save('declare',(await status(f)).declare)).status,200);
  await f.db.prepare("UPDATE user SET role='guardian' WHERE id=?").bind(A).run();
  const blocked=await status(f);
  assert.equal(blocked.declare,null);
  assert.equal((await f.save('withdraw',blocked.withdraw)).status,200);
  assert.deepEqual((await f.rows()).map(row=>row.action),['declare','withdraw','declare','withdraw']);
});

test('strict request origin, shape, private UI binding, active visibility, and no account mode', async t => {
  const f=await fixture(t);
  await f.profile('select',A);
  const {declare}=await status(f);
  for (const headers of [{origin:'https://other.invalid'},{origin:''},{'sec-fetch-site':'cross-site'},{'content-type':'text/plain'}])
    assert.equal((await f.save('declare',declare,A,{headers})).status,403);
  for (const body of [{action:'declare',token:declare,id:A},{action:'declare',token:declare,profileId:B},['declare',declare],'bad-json'])
    assert.equal((await f.send(path,'POST',A,body)).status,400);
  assert.equal((await f.send(path+'?profile='+A)).status,400);
  assert.equal((await f.save('withdraw',declare)).status,409);
  assert.equal((await f.save('declare',declare.slice(0,-1)+(declare.endsWith('z')?'a':'z'))).status,409);
  assert.equal((await f.get(B)).status,409);
  await f.db.prepare('UPDATE user SET status=? WHERE id=?').bind('disabled',A).run();
  assert.equal((await f.get()).status,403);
  assert.equal((await f.save('declare',declare)).status,403);
  assert.deepEqual(await f.rows(),[]);
  const disabled=await fixture(t,'');
  assert.equal((await disabled.get()).status,404);
});

test('expired form context protects old first delivery but status still prompts reselection', async t => {
  const f=await fixture(t);
  await f.profile('select',A);
  const action=(await status(f)).declare;
  await f.db.prepare('UPDATE speaking_declaration_contexts SET expires_at=1').run();
  const expired=await status(f);
  assert.deepEqual(expired,{reselect:true});
  assert.equal((await f.save('declare',action)).status,409);
  assert.deepEqual(await f.rows(),[]);
});

test('displaced old cookies cannot read A’s stored declaration or conflict; fresh self selection can withdraw', async t => {
  const f=await fixture(t);
  await f.profile('select',A);
  assert.equal((await f.save('declare',(await status(f)).declare)).status,200);
  await f.db.prepare('INSERT INTO guardians(guardian_id,learner_id) VALUES(?,?)').bind(B,A).run();
  assert.equal((await status(f)).blocked,true);
  const oldJar=f.jar();
  const prechecked = await getDeclarationContext(f.db, oldJar, fixtureSecret, A, Date.now());
  assert.ok(prechecked);
  await f.profile('select',B);
  assert.deepEqual(await readDeclaration(f.db, {
    profile:A, legacyVisible:false, context:prechecked, secret:fixtureSecret,
  }),{reselect:true},"the SQL state read must deny if rotation occurred after context precheck");
  const stale=await f.send(path,'GET',A,undefined,{headers:{cookie:oldJar}});
  assert.equal(stale.status,200);
  assert.equal(stale.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await stale.json(),{reselect:true});
  await f.profile('select',A);
  const current=await status(f);
  assert.equal(current.recorded,true);
  assert.equal(current.blocked,true);
  assert.equal(current.declare,null);
  assert.equal((await f.save('withdraw',current.withdraw)).status,200);
  const secondOldJar=f.jar();
  await f.profile('manage');
  const staleManage=await f.send(path,'GET',A,undefined,{headers:{cookie:secondOldJar}});
  assert.equal(staleManage.status,200);
  assert.deepEqual(await staleManage.json(),{reselect:true});
});
