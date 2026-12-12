// One-time e-mail code step-up for the owner-only Speaking pilot, through the real route.
// Synthetic identities; the mail provider is a mocked fetch and nothing leaves the process.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {memoryDb} from './d1-adapter.mjs';
import {HOUSE_COOKIE,PROFILE_COOKIE,signValue} from '../lib/household.ts';
import {ownerPilot} from '../lib/speaking/owner.ts';
import {OWNER_CODE_COOKIE,OWNER_CODE_MS,newOwnerCode,sendOwnerCode,verifyOwnerCode} from '../lib/speaking/owner-code.ts';

const runtime = globalThis.ownerCodeFixture = {env:{},headers:new Headers()};
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.ownerCodeFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.ownerCodeFixture.headers',context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const ownerRoute = await import('../app/api/speaking/owner/route.ts');
const profilesRoute = await import('../app/api/profiles/route.ts');
hooks.deregister();

const owner='usr_owner_synthetic';
const other='prf_0123456789abcdef0123';
const ownerAddress='owner@example.test';
const secret='s'.repeat(40);
const origin='https://hub.example.test';
const env={
  APP_ENV:'production',ENVIRONMENT:'production',APP_ORIGIN:origin,
  HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:owner,PROFILE_COOKIE_SECRET:secret,
  HOUSEHOLD_LIMITER:{async limit(){return {success:true};}},
  RESEND_API_KEY:'synthetic-mail-key',EMAIL_FROM:'Learning Hub <no-reply@example.test>',
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-shared-fixture',SPEAKING_ENABLED:'false',
  SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_PROFILE_ID:owner,SPEAKING_OWNER_ACCOUNT_ID:owner,SPEAKING_OWNER_SUBJECT_ID:'sub_cccccccccccccccccccc',
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'2',
  SPEAKING_ROOM:{},
};

// The route modules hold this object, so it is updated in place.
function setEnv(values) {
  for (const key of Object.keys(runtime.env)) delete runtime.env[key];
  Object.assign(runtime.env,values);
}

function setup(t,overrides={}) {
  const db=memoryDb({through:'0055'});
  t.after(()=>db.sqlite.close());
  const user=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,?,?,'active',1)");
  user.run(owner,'Synthetic owner',ownerAddress,1,'admin');
  user.run(other,'Synthetic adult','profile+'+other+'@local.invalid',0,'learner');
  const settings=db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')");
  settings.run(owner);settings.run(other);
  db.sqlite.prepare('INSERT INTO speaking_profile_verifications (learner_id,account_id) VALUES(?,?)').run(owner,owner);
  // No account/password row: the owner has never set a usable password.
  setEnv({...env,DB:db,...overrides});
  return db;
}

/** A browser: its household session cookie, chosen profile and whatever cookies the server set. */
async function browser(profile,house='house-a') {
  const jar=new Map([
    [HOUSE_COOKIE,await signValue(secret,'house:'+(Date.now()+86_400_000)+(house==='house-a' ? '' : '1'))],
    [PROFILE_COOKIE,await signValue(secret,profile)],
  ]);
  const header=()=>[...jar].filter(([,v])=>v).map(([k,v])=>k+'='+encodeURIComponent(v)).join('; ');
  const absorb=response=>{
    for (const line of response.headers.getSetCookie()) {
      const [pair]=line.split(';');
      const at=pair.indexOf('=');
      jar.set(pair.slice(0,at),decodeURIComponent(pair.slice(at+1)));
    }
    return response;
  };
  const request=(path,method,body)=>new Request(origin+path,{method,headers:{cookie:header(),origin,'content-type':'application/json'},
    ...(body ? {body:JSON.stringify(body)} : {})});
  const call=async(route,path,method,body)=>{
    runtime.headers=new Headers({cookie:header()});
    return absorb(await route[method](request(path,method,body)));
  };
  const select=id=>call(profilesRoute,'/api/profiles','POST',{action:'select',id});
  await select(profile);
  const state=async()=> (await (await call(ownerRoute,'/api/speaking/owner','GET')).json());
  async function act(action,extra={}) {
    const current=await state();
    return call(ownerRoute,'/api/speaking/owner','POST',{action,scope:current.scope ?? 'unavailable',revision:current.revision ?? 0,...extra});
  }
  return {
    jar,header,request,state,select,
    send:(extra={})=>act('send',extra),
    verify:code=>act('verify',{code}),
    pending:async()=> (await state()).codePending ?? false,
  };
}

function mailbox(t,respond=()=>Response.json({id:'synthetic'})) {
  const sent=[];
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const url=String(input instanceof Request ? input.url : input);
    if (url!=='https://api.resend.com/emails') throw new Error('unexpected network call to '+url);
    const body=JSON.parse(init.body);
    sent.push(body);
    return respond(body);
  });
  return {sent,code:()=>/Mã mở bài Nói: (\d{6})/.exec(sent.at(-1).text)[1]};
}
function quietLogs(t) {
  const lines=[];
  for (const level of ['log','warn','error','info']) t.mock.method(console,level,(...args)=>lines.push(args.map(String).join(' ')));
  return lines;
}
const wrongCode=code=>String((Number(code)+1)%1_000_000).padStart(6,'0');

test('codes are six uniform CSPRNG digits and reject the biased tail',()=>{
  assert.match(newOwnerCode(),/^\d{6}$/);
  const values=[4_294_967_295,4_294_000_000,123_456];
  assert.equal(newOwnerCode(array=>{array[0]=values.shift();return array;}),'123456');
});

test('the owner receives a code at the account address, exchanges it once for a personal browser session, and nothing leaks',async t=>{
  const db=setup(t);
  const mail=mailbox(t);
  const logs=quietLogs(t);
  const me=await browser(owner);
  const sent=await me.send();
  assert.equal(sent.status,200);
  const sentText=await sent.text();
  assert.deepEqual(JSON.parse(sentText),{ok:true});
  assert.equal(mail.sent.length,1);
  assert.equal(mail.sent[0].to,ownerAddress);
  const code=mail.code();
  const nonce=me.jar.get(OWNER_CODE_COOKIE);
  assert.ok(!sentText.includes(code) && !sentText.includes(ownerAddress));
  assert.ok(sent.headers.getSetCookie().some(value=>/^lh_speaking_code=[a-f0-9]{32}; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=600; Secure$/.test(value)));
  const row=db.sqlite.prepare('SELECT * FROM speaking_owner_codes').get();
  assert.equal(row.state,'sent');
  assert.ok(!JSON.stringify(row).includes(code),'only a keyed digest is stored');

  const wrong=await me.verify(wrongCode(code));
  assert.equal(wrong.status,403);
  const ok=await me.verify(code);
  assert.equal(ok.status,200);
  const okText=await ok.text();
  assert.deepEqual(JSON.parse(okText),{ok:true});
  const cookies=ok.headers.getSetCookie();
  assert.ok(cookies.some(line=>line.startsWith('lh_speaking_device=')));
  assert.ok(cookies.some(line=>line.startsWith(OWNER_CODE_COOKIE+'=;')),'code cookie cleared');
  assert.equal((await me.state()).verified,true);
  const device=db.sqlite.prepare('SELECT * FROM speaking_owner_devices').get();
  assert.match(device.token_hash,/^[a-f0-9]{64}$/);
  assert.notEqual(device.token_hash,me.jar.get('lh_speaking_device'));
  assert.equal(device.generation,null,'the new personal session cannot be used by the legacy client');
  // Replay of a used code, even with the old browser nonce restored, opens nothing.
  me.jar.set(OWNER_CODE_COOKIE,nonce);
  assert.equal((await me.verify(code)).status,409);
  for (const line of logs) assert.ok(!line.includes(code) && !line.includes(ownerAddress) && !line.includes('synthetic-mail-key'),line);
});

test('the recipient never comes from the browser and every other profile gets the unconfigured answer',async t=>{
  setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const me=await browser(owner);
  assert.equal((await me.send({to:'attacker@example.test'})).status,400);
  const them=await browser(other);
  assert.equal((await them.send()).status,409);
  assert.equal((await them.verify('123456')).status,409);
  setEnv({...runtime.env,SPEAKING_OWNER_PILOT:'false'});
  assert.equal((await me.send()).status,409);
  assert.equal(mail.sent.length,0);
});

test('another browser, another household session or a profile switch cannot use the code',async t=>{
  setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const me=await browser(owner);
  assert.equal((await me.send()).status,200);
  const code=mail.code();
  const nonce=me.jar.get(OWNER_CODE_COOKIE);

  const otherDevice=await browser(owner);
  assert.equal((await otherDevice.verify(code)).status,403,'no nonce');
  const otherSession=await browser(owner,'house-b');
  otherSession.jar.set(OWNER_CODE_COOKIE,nonce);
  assert.equal((await otherSession.verify(code)).status,403,'same nonce, different household session');

  // Switching away and back on this browser forgets the pending code.
  assert.equal((await me.select(other)).status,200);
  assert.equal((await me.select(owner)).status,200);
  me.jar.set(OWNER_CODE_COOKIE,nonce);
  assert.equal((await me.verify(code)).status,403);
});

test('a reloaded tab can see that its own code is still waiting; nothing else can, and it never sends',async t=>{
  setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const me=await browser(owner);
  assert.equal(await me.pending(),false);
  assert.equal((await me.send()).status,200);
  assert.equal(mail.sent.length,1);
  // Back from the mail app, the same tab (or its reload) reads the waiting code without a new e-mail or cookie.
  for (let i=0;i<3;i++) assert.equal(await me.pending(),true);
  assert.equal(mail.sent.length,1);
  const otherDevice=await browser(owner);
  assert.equal(await otherDevice.pending(),false);
  const otherSession=await browser(owner,'house-b');
  otherSession.jar.set(OWNER_CODE_COOKIE,me.jar.get(OWNER_CODE_COOKIE));
  assert.equal(await otherSession.pending(),false);
  assert.equal(await (await browser(other)).pending(),false);
  // Once used, or after five wrong tries, the code is no longer waiting.
  for (let i=0;i<5;i++) await me.verify(wrongCode(mail.code()));
  assert.equal(await me.pending(),false);
  assert.equal((await me.send()).status,429,'the one-minute hold still applies');
  assert.equal(mail.sent.length,1);
});

test('attempts per code, send hold and hourly send budget are enforced before any e-mail',async t=>{
  const db=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const me=await browser(owner);
  assert.equal((await me.send()).status,200);
  const code=mail.code();
  for (let i=0;i<5;i++) assert.equal((await me.verify(wrongCode(code))).status,403);
  assert.equal((await me.verify(code)).status,403,'attempts exhausted');
  const held=await me.send();
  assert.equal(held.status,429,'second send within the hold');
  assert.equal(mail.sent.length,1);

  const pilot=ownerPilot(runtime.env);
  const request=()=>new Request(origin+'/api/speaking/owner',{headers:{cookie:me.header()}});
  db.sqlite.prepare('DELETE FROM speaking_owner_codes').run();
  let now=Date.now();
  for (let i=0;i<5;i++,now+=61_000) assert.equal((await sendOwnerCode(db,runtime.env,pilot,request(),now)).status,'sent');
  assert.equal((await sendOwnerCode(db,runtime.env,pilot,request(),now)).status,'held','sixth send within the hour');
  assert.equal((await sendOwnerCode(db,runtime.env,pilot,request(),now+3_600_000)).status,'sent','new window');
  assert.equal(mail.sent.length,7);
});

test('a code expires after ten minutes and a newer code replaces the older one',async t=>{
  const db=setup(t);
  const mail=mailbox(t);
  const pilot=ownerPilot(runtime.env);
  const me=await browser(owner);
  const at=Date.now();
  const first=await sendOwnerCode(db,runtime.env,pilot,new Request(origin+'/x',{headers:{cookie:me.header()}}),at);
  const firstCode=mail.code();
  const withNonce=cookie=>new Request(origin+'/x',{headers:{cookie:me.header()+'; '+cookie.split(';')[0]}});
  assert.equal(await verifyOwnerCode(db,runtime.env,pilot,withNonce(first.cookie),firstCode,at+OWNER_CODE_MS),'rejected','expired');
  const second=await sendOwnerCode(db,runtime.env,pilot,withNonce(first.cookie),at+61_000);
  assert.equal(await verifyOwnerCode(db,runtime.env,pilot,withNonce(second.cookie),firstCode,at+62_000),'rejected','replaced');
  assert.equal(await verifyOwnerCode(db,runtime.env,pilot,withNonce(second.cookie),mail.code(),at+62_000),'verified');
});

test('parallel sends e-mail once and parallel verifications open exactly one permit',async t=>{
  const db=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const pilot=ownerPilot(runtime.env);
  const me=await browser(owner);
  const request=new Request(origin+'/x',{headers:{cookie:me.header()}});
  const sends=await Promise.all([1,2,3].map(()=>sendOwnerCode(db,runtime.env,pilot,request)));
  assert.deepEqual(sends.map(result=>result.status).sort(),['held','held','sent']);
  assert.equal(mail.sent.length,1);
  const cookie=sends.find(result=>result.status==='sent').cookie.split(';')[0];
  const verifying=new Request(origin+'/x',{headers:{cookie:me.header()+'; '+cookie}});
  const results=await Promise.all([1,2,3,4].map(()=>verifyOwnerCode(db,runtime.env,pilot,verifying,mail.code())));
  assert.deepEqual(results.sort(),['rejected','rejected','rejected','verified']);
});

test('delivery failure or missing mail configuration leaves no usable code and reveals no provider detail',async t=>{
  const db=setup(t);
  const logs=quietLogs(t);
  const mail=mailbox(t,()=>new Response('{"message":"provider secret detail '+ownerAddress+'"}',{status:500}));
  const me=await browser(owner);
  const failed=await me.send();
  assert.equal(failed.status,503);
  const text=await failed.text();
  assert.deepEqual(JSON.parse(text),{error:'Chưa gửi được mã. Thử lại sau ít phút.'});
  assert.equal(failed.headers.get('set-cookie'),null,'no nonce for an undelivered code');
  assert.equal(db.sqlite.prepare('SELECT state FROM speaking_owner_codes').get().state,'failed');
  const pilot=ownerPilot(runtime.env);
  const binding=db.sqlite.prepare('SELECT binding_hash FROM speaking_owner_codes').get().binding_hash;
  assert.match(binding,/^[a-f0-9]{64}$/);
  // Even someone holding the delivered text cannot use a code whose delivery was not confirmed.
  assert.equal(await verifyOwnerCode(db,runtime.env,pilot,new Request(origin+'/x',{headers:{cookie:me.header()}}),mail.code()),'rejected');
  for (const line of [...logs,text]) assert.ok(!line.includes('provider secret detail') && !line.includes(mail.code()),line);

  db.sqlite.prepare('DELETE FROM speaking_owner_codes').run();
  setEnv({...runtime.env,RESEND_API_KEY:undefined});
  assert.equal((await me.send()).status,503);
  assert.equal(mail.sent.length,1,'no provider call without configuration');

  // Production without the rate limiter refuses before any code exists.
  db.sqlite.prepare('DELETE FROM speaking_owner_codes').run();
  setEnv({...env,DB:db,HOUSEHOLD_LIMITER:undefined});
  assert.equal((await me.send()).status,503);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_owner_codes').get().n,0);
});

test('a verified address on the configured account is required; unverified accounts get the unconfigured answer',async t=>{
  const db=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  db.sqlite.prepare('UPDATE user SET email_verified=0 WHERE id=?').run(owner);
  const me=await browser(owner);
  assert.equal((await me.send()).status,409);
  assert.equal(mail.sent.length,0);
});
