import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { memoryDb } from './d1-adapter.mjs';
import { householdSessionKey, signValue } from '../lib/household.ts';
import { sha256Hex } from '../lib/hash.ts';
import { changeDeclarationContext, selectionDigest } from '../lib/speaking/self-declaration-context.ts';
import { issueProfileDevice } from '../lib/speaking/owner-device.ts';
import { memoryEvidenceFixture } from './notebook-memory-evidence-fixture.mjs';
import { berlinDay } from '../lib/daily-policy.ts';
import { previousProfileWeek } from '../lib/subjects/notebook-memory-evidence.ts';
import { addDays } from '../lib/learner-model/rules.ts';

const env = globalThis.notebookMemoryEnv = {};
const hooks = registerHooks({ resolve(name,ctx,next) {
  if (name==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.notebookMemoryEnv',ctx);
  if (name==='next/headers') return next('data:text/javascript,export const headers=()=>{throw Error()}',ctx);
  try { return next(name,ctx); } catch (e) {
    if (e.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(name) && !/\.[a-z]+$/i.test(name)) return next(name+'.ts',ctx);
    throw e;
  }
}});
const route = await import('../app/api/subjects/[id]/memory/route.ts');
hooks.deregister();

test('selected self only; per-book revision fences concurrent writes, clearing and archived access',async t=>{
  const db=memoryDb({ through:'0092' });
  t.after(()=>db.sqlite.close());
  const owner='memory-owner', other='other-profile', ids=['a','b'].map(c=>'sub_'+c.repeat(20));
  const secret='memory-test-'.repeat(4), origin='https://learn.example.test';
  Object.assign(env,{DB:db,ENVIRONMENT:'local',PROFILE_COOKIE_SECRET:secret,HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:owner+','+other});
  const sql=db.sqlite;
  for (const id of [owner,other])
    sql.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,1,'learner','active',1)").run(id,id,id+'@example.test');
  for (const id of [owner,other])
    sql.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role) VALUES(?,45,'t','adult')").run(id);
  for (const id of ids) sql.prepare("INSERT INTO subjects(id,learner_id,title,template,status,goal,level,revision,created_by,created_at,updated_at) VALUES(?,?,?,'skill','active','existing goal','B1',17,?,'t','t')").run(id,owner,id,owner);
  const scope=await signValue(secret,owner), alternate=await signValue(secret,other);
  const manage=await signValue(secret,String(Math.floor(Date.now()/1000)+3600));
  const house='lh_house='+await signValue(secret,'house:'+(Date.now()+3600000));
  const selected='lh_profile='+scope+'; '+house;
  const pair=header=>header.split(';')[0];
  const context=pair(await changeDeclarationContext(db,selected,secret,owner,true));
  const withContext=selected+'; '+context;
  const hash=await sha256Hex(await householdSessionKey(new Request(origin,{headers:{cookie:withContext}}),env));
  const claim=await selectionDigest(withContext,secret);
  sql.prepare('INSERT INTO speaking_profile_verifications(learner_id,account_id,generation,verified_at) VALUES(?,?,1,?)').run(owner,owner,Date.now());
  const issue=async (account, householdHash=hash)=>pair(await issueProfileDevice(db,secret,{
    learner:owner,account,project:'proj_SyntheticFixture01',generation:1,householdHash,selection:claim,guard:{sql:'1',params:[]},
  },true,true));
  const good=withContext+'; '+await issue(owner);
  const borrowed=withContext+'; '+await issue(other);
  const wrongHouse=withContext+'; '+await issue(owner,'0'.repeat(64));
  const call=(id, method='GET', value, opts={})=>route[method](new Request(origin+'/api/subjects/'+id+'/memory'+(opts.query??''),{
    method,headers:{cookie:opts.cookie??good,...opts.actor===null?{}:{'X-LH-Profile':opts.actor??owner},origin:opts.origin??origin},
    ...(value===undefined?{}:{body:JSON.stringify(value)})}),{params:Promise.resolve({id})});
  const [a,b]=ids;
  for (const cookie of [selected,withContext,borrowed,wrongHouse]) {
    const blocked=await call(a,'GET',undefined,{cookie});
    assert.equal(blocked.status,403);
    assert.deepEqual(Object.keys(await blocked.json()).sort(),['code','error']);
    assert.equal((await call(a,'PATCH',{body:'cannot write',revision:0},{cookie})).status,403);
  }
  const fresh=await call(a);
  assert.equal(fresh.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await fresh.json(),{body:'',revision:0});
  assert.equal((await call(a,'PATCH',{body:'x',revision:0},{origin:'https://invalid.test'})).status,403);
  for (const opts of [{cookie:'lh_profile='+alternate,actor:other},{actor:null},{query:'?learner='+owner},{cookie:'lh_profile='+scope+'; lh_manage='+manage}]) {
    assert.equal((await call(a,'GET',undefined,opts)).status,404);
    assert.equal((await call(a,'PATCH',{body:'x',revision:0},opts)).status,404);
  }
  assert.equal((await call(a,'GET',undefined,{cookie:''})).status,401);
  assert.equal((await call(a,'PATCH',{body:'x'.repeat(4001),revision:0})).status,400);
  const saved=await call(a,'PATCH',{body:' Keep exact text\nnext line ',revision:0});
  assert.deepEqual(await saved.json(),{body:' Keep exact text\nnext line ',revision:1});
  assert.deepEqual(await (await call(b)).json(),{body:'',revision:0});
  const results=await Promise.all(['winner?','stale?'].map(body=>call(a,'PATCH',{body,revision:1})));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.equal((await results.find(r=>r.status===409).json()).code,'memory_stale');
  assert.deepEqual(await (await call(a,'PATCH',{body:'',revision:2})).json(),{body:'',revision:3});
  assert.equal((await call(a,'PATCH',{body:'stale resurrect',revision:0})).status,409);
  assert.deepEqual({...sql.prepare('SELECT goal,level,revision FROM subjects WHERE id=?').get(a)},
    {goal:'existing goal',level:'B1',revision:17});
  const review = (id, value, opts={}) => call(id,'POST',value,opts);
  const unread = await review(a,{action:'preview',revision:3},{cookie:selected});
  assert.equal(unread.status,403);
  const day=berlinDay(), previous=addDays(day,-1);
  sql.exec(memoryEvidenceFixture({learner:owner,book:a,days:[previous,previous,previous,day,day,day]}));
  assert.deepEqual(await (await review(b,{action:'preview',revision:0})).json(),{status:'not_enough'});
  assert.equal((await review(a,{action:'preview',revision:3},{origin:'https://invalid.test'})).status,403);
  const v=await (await review(a,{action:'preview',revision:3})).json();
  assert.equal(v.status,'ready');
  assert.match(v.note,/6 câu tự làm lần đầu trong 2 ngày, 4 đúng, 1 đúng một phần, 1 chưa đúng/);
  assert.deepEqual(await (await call(a)).json(),{body:'',revision:3});
  const apply = token => review(a,{action:'apply',revision:3,evidenceKey:token});
  assert.equal((await apply('b'.repeat(64))).status,409);
  sql.prepare("UPDATE attempts SET current_grade_id=NULL WHERE id='memory_a_5'").run();
  assert.equal((await apply(v.evidenceKey)).status,409);
  sql.prepare("UPDATE attempts SET current_grade_id='memory_grade_5' WHERE id='memory_a_5'").run();
  assert.equal((await call(a,'PATCH',{body:'note prefix\n ',revision:3})).status,200);
  assert.equal((await apply(v.evidenceKey)).status,409);
  const r=await (await review(a,{action:'preview',revision:4})).json();
  const apply4=()=>review(a,{action:'apply',revision:4,evidenceKey:r.evidenceKey});
  const rawPrepare=db.prepare.bind(db);
  let prevented=false;
  db.prepare=query => {
    if (!prevented && query.includes('INSERT INTO notebook_memory') && query.includes('memory-review-v1')) {
      prevented=true;
      sql.prepare("UPDATE attempts SET current_grade_id=NULL WHERE id='memory_a_5'").run();
    }
    return rawPrepare(query);
  };
  assert.equal((await apply4()).status,409);
  assert.equal(prevented,true);
  db.prepare=rawPrepare;
  assert.deepEqual(await (await call(a)).json(),{body:'note prefix\n ',revision:4});
  sql.prepare("UPDATE attempts SET current_grade_id='memory_grade_5' WHERE id='memory_a_5'").run();
  assert.deepEqual(await (await apply4()).json(),{body:'note prefix\n \n\n'+r.note,revision:5});
  assert.deepEqual(await (await review(a,{action:'preview',revision:5})).json(),{status:'already_saved'});
  assert.equal((await apply4()).status,409);

  const week=previousProfileWeek(berlinDay());
  sql.prepare("UPDATE attempts SET day=CASE WHEN id IN ('memory_a_0','memory_a_1','memory_a_2') THEN ? ELSE ? END").run(week.from,week.through);
  sql.prepare("UPDATE learning_lessons SET completed_at='2026-03-29T12:00:00Z'").run();
  const weekly=async()=>await (await call(a,'GET',undefined,{query:'?weekly=1'})).json();
  assert.match((await weekly()).weekly,/6 câu tự làm lần đầu/);
  assert.equal((await weekly()).approach,null);
  sql.prepare("UPDATE subjects SET source_scope='supplemental' WHERE id=?").run(a);
  assert.match((await weekly()).approach,/mở đầu bằng một ví dụ/);
    await changeDeclarationContext(db,good,secret,other,true);
  assert.equal((await call(a)).status,403);
  assert.equal((await call(a,'PATCH',{body:'stale selection',revision:3})).status,403);
  assert.equal(sql.prepare('SELECT revision FROM notebook_memory WHERE subject_id=?').get(a).revision,5);
  const renewedContext=pair(await changeDeclarationContext(db,selected,secret,owner,true));
  const freshSelection=await selectionDigest(renewedContext,secret);
  const renewedDevice=pair(await issueProfileDevice(db,secret,{
    learner:owner,account:owner,project:'proj_SyntheticFixture01',generation:1,householdHash:hash,selection:freshSelection,guard:{sql:'1',params:[]},
  },true,true));
  const renewed=selected+'; '+renewedContext+'; '+renewedDevice;
  assert.equal((await call(a,'GET',undefined,{cookie:renewed})).status,200);
  sql.prepare('UPDATE speaking_owner_devices SET revoked_at=? WHERE selection_digest=?').run(Date.now(),freshSelection);
  assert.equal((await call(a,'GET',undefined,{cookie:renewed})).status,403);
  assert.equal((await call(a,'PATCH',{body:'revoked device',revision:3},{cookie:renewed})).status,403);
  sql.prepare("UPDATE subjects SET status='archived' WHERE id=?").run(a);
  assert.equal((await call(a)).status,404);
  assert.equal((await call(a,'PATCH',{body:'stay archived',revision:3})).status,404);
});
