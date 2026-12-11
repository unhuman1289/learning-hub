// "Ghi nhớ thiết bị này" (this browser's sign-in) for the owner-only Speaking pilot, through the real routes.
// Synthetic identities; the mail provider is a mocked fetch and nothing leaves the process.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {memoryDb} from './d1-adapter.mjs';
import {HOUSE_COOKIE,PROFILE_COOKIE,signValue} from '../lib/household.ts';
import {OWNER_COOKIE,ownerPilot,ownerPermitHash} from '../lib/speaking/owner.ts';
import {enrollOwner,OWNER_DEVICE_COOKIE,OWNER_DEVICE_IDLE_MS,ownerDeviceUntil,ownerGeneration,rememberOwnerDevice,touchOwnerDevice} from '../lib/speaking/owner-device.ts';

/** Enrolls the pilot the way a verified code does and returns the generation. */
async function enrolled(db,pilot,now){const generation=await ownerGeneration(db,pilot,now);assert.ok(await enrollOwner(db,pilot,generation,now));return generation;}

const runtime = globalThis.ownerDeviceFixture = {env:{},headers:new Headers()};
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.ownerDeviceFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.ownerDeviceFixture.headers',context);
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
  return {
    jar,header,request,
    send:(extra={})=>call(ownerRoute,'/api/speaking/owner','POST',{action:'send',...extra}),
    verify:(code,remember)=>call(ownerRoute,'/api/speaking/owner','POST',{action:'verify',code,...(remember===undefined ? {} : {remember})}),
    resume:()=>call(ownerRoute,'/api/speaking/owner','POST',{action:'resume'}),
    state:async()=>{const reply=await call(ownerRoute,'/api/speaking/owner','GET');return reply.status===200 ? reply.json() : reply.status;},
    leave:()=>call(profilesRoute,'/api/profiles','POST',{action:'leave'}),
    lock:()=>call(ownerRoute,'/api/speaking/owner','DELETE'),
    pending:async()=>{const reply=await call(ownerRoute,'/api/speaking/owner','GET');return reply.status===200 ? (await reply.json()).codePending : reply.status;},
    select:id=>call(profilesRoute,'/api/profiles','POST',{action:'select',id}),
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

const deviceRows=db=>db.sqlite.prepare('SELECT * FROM speaking_owner_devices ORDER BY created_at').all();
/** Verifies with the e-mailed code on this browser; remember is the explicit box. */
async function verified(me,mail,remember) {
  assert.equal((await me.send()).status,200);
  const reply=await me.verify(mail.code(),remember);
  assert.equal(reply.status,200);
  return reply;
}
/** The 15-minute permit ended (or was never there): only the remembered device cookie is left. */
const dropPermit=me=>me.jar.delete(OWNER_COOKIE);

test('a remembered private browser renews the short permit without a new e-mail, and stores only a digest',async t=>{
  const db=setup(t);
  const mail=mailbox(t);
  const logs=quietLogs(t);
  const me=await browser(owner);
  const reply=await verified(me,mail,true);
  assert.deepEqual(await reply.json(),{steppedUp:true,expiresInSeconds:900,remembered:true});
  const line=reply.headers.getSetCookie().find(value=>value.startsWith(OWNER_DEVICE_COOKIE+'='));
  assert.match(line,/^lh_speaking_device=[a-f0-9]{64}; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=15552000; Secure$/);
  const token=me.jar.get(OWNER_DEVICE_COOKIE);
  const [row]=deviceRows(db);
  assert.equal(row.learner_id,owner);
  assert.equal(row.expires_at-row.created_at,OWNER_DEVICE_IDLE_MS);
  assert.equal(row.generation,1);
  assert.ok(!JSON.stringify(row).includes(token),'only a keyed digest is stored');

  dropPermit(me);
  const state=await me.state();
  assert.equal(state.remembered,true);
  assert.equal(state.rememberedUntil,row.expires_at);
  assert.equal(state.enrolled,true);
  const resumed=await me.resume();
  assert.equal(resumed.status,200);
  const resumedBody=await resumed.json();
  assert.equal(resumedBody.steppedUp,true);
  assert.equal(resumedBody.expiresInSeconds,900,'still the short permit, not a long call grant');
  assert.match(await ownerPermitHash(db,me.header(),secret,ownerPilot(runtime.env),owner),/^[a-f0-9]{64}$/);
  assert.equal(mail.sent.length,1,'no new e-mail');
  assert.ok(deviceRows(db)[0].last_used_at>=row.created_at);
  assert.equal(me.jar.get(OWNER_DEVICE_COOKIE),token,'resume keeps the token');
  assert.match(resumed.headers.getSetCookie().find(value=>value.startsWith(OWNER_DEVICE_COOKIE+'=')),
    new RegExp('^lh_speaking_device='+token+'; Path=/api; HttpOnly; SameSite=Strict; Max-Age=15552000; Secure$'),'and renews its lifetime on use');
  for (const entry of logs) assert.ok(!entry.includes(token) && !entry.includes(ownerAddress) && !entry.includes(mail.code()),entry);
});

test('another profile, another browser, a forged or lost cookie and another household session get nothing',async t=>{
  const db=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const me=await browser(owner);
  await verified(me,mail,true);
  const token=me.jar.get(OWNER_DEVICE_COOKIE);

  const someoneElse=await browser(other);
  someoneElse.jar.set(OWNER_DEVICE_COOKIE,token);
  assert.equal((await someoneElse.resume()).status,404,'other profile gets the unconfigured answer');
  assert.equal(await someoneElse.state(),404);
  assert.equal(await ownerDeviceUntil(db,secret,ownerPilot(runtime.env),other,someoneElse.header()),null);

  const otherDevice=await browser(owner);
  assert.equal((await otherDevice.resume()).status,403,'no cookie');
  assert.equal((await otherDevice.state()).remembered,false);
  otherDevice.jar.set(OWNER_DEVICE_COOKIE,'f'.repeat(64));
  const forged=await otherDevice.resume();
  assert.equal(forged.status,403);
  assert.ok(forged.headers.getSetCookie().some(value=>value.startsWith(OWNER_DEVICE_COOKIE+'=;')),'a useless cookie is cleared');
  assert.equal(await ownerPermitHash(db,otherDevice.header(),secret,ownerPilot(runtime.env),owner),null);

  const noHouse=await browser(owner);
  noHouse.jar.set(OWNER_DEVICE_COOKIE,token);
  noHouse.jar.delete(HOUSE_COOKIE);
  assert.notEqual((await noHouse.resume()).status,200,'the household gate is still required');

  // Site data cleared on the remembered browser: back to the e-mailed code.
  dropPermit(me);
  me.jar.delete(OWNER_DEVICE_COOKIE);
  assert.equal((await me.state()).remembered,false);
  assert.equal((await me.resume()).status,403);
  assert.equal(deviceRows(db)[0].revoked_at,null,'a lost cookie does not need a server change');
});

test('"Quên thiết bị", lock and any profile switch end the grant, and an ended grant never comes back',async t=>{
  const db=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const me=await browser(owner);
  await verified(me,mail,true);
  const first=me.jar.get(OWNER_DEVICE_COOKIE);
  const forget=await me.lock();
  assert.equal(forget.status,200);
  assert.deepEqual(await forget.json(),{steppedUp:false,remembered:false});
  assert.ok(forget.headers.getSetCookie().some(value=>value.startsWith(OWNER_DEVICE_COOKIE+'=;')));
  assert.ok(deviceRows(db)[0].revoked_at);
  me.jar.set(OWNER_DEVICE_COOKIE,first);
  assert.equal((await me.resume()).status,403,'replayed after forgetting');

  // Remember again: a new token; the old one stays dead.
  t.mock.timers.enable({apis:['Date'],now:Date.now()+61_000});
  await verified(me,mail,true);
  const second=me.jar.get(OWNER_DEVICE_COOKIE);
  assert.notEqual(second,first);
  me.jar.set(OWNER_DEVICE_COOKIE,first);
  dropPermit(me);
  assert.equal((await me.resume()).status,403,'old token not resurrected by a new enrollment');

  // Switching profile on this browser ends it, even if the old cookie is put back afterwards.
  me.jar.set(OWNER_DEVICE_COOKIE,second);
  const switched=await me.select(other);
  assert.equal(switched.status,200);
  assert.ok(switched.headers.getSetCookie().some(value=>value.startsWith(OWNER_DEVICE_COOKIE+'=;')));
  assert.equal((await me.select(owner)).status,200);
  me.jar.set(OWNER_DEVICE_COOKIE,second);
  dropPermit(me);
  assert.equal((await me.resume()).status,403);
  assert.equal((await me.state()).remembered,false);
  assert.ok(deviceRows(db).every(row=>row.revoked_at),'every grant this browser held is ended');

  // Leaving the profile works the same way.
  t.mock.timers.setTime(Date.now()+61_000);
  await verified(me,mail,true);
  const third=me.jar.get(OWNER_DEVICE_COOKIE);
  assert.equal((await me.leave()).status,200);
  assert.equal((await me.select(owner)).status,200);
  me.jar.set(OWNER_DEVICE_COOKIE,third);
  assert.equal((await me.resume()).status,403);
});

test('verifying without the box on a remembered browser forgets it',async t=>{
  const db=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const me=await browser(owner);
  await verified(me,mail,true);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+61_000});
  const plain=await verified(me,mail,false);
  assert.equal((await plain.json()).remembered,false);
  assert.ok(plain.headers.getSetCookie().some(value=>value.startsWith(OWNER_DEVICE_COOKIE+'=;')));
  assert.ok(deviceRows(db)[0].revoked_at);
});

test('no fixed re-verification: a sign-in renews on use with no total cap, ends after 180 idle days, and on e-mail, role or guardian changes',async t=>{
  const db=setup(t);
  quietLogs(t);
  const pilot=ownerPilot(runtime.env);
  const at=Date.now();
  const day=86_400_000;
  const signIn=async(now=at)=>{
    const line=await rememberOwnerDevice(db,secret,pilot,null,true,await enrolled(db,pilot,now),now);
    return OWNER_DEVICE_COOKIE+'='+line.split(';')[0].split('=')[1];
  };
  const kept=await signIn();
  // Used every 150 days, it stays open past 30 days, past 400 days and on: no total cap.
  for (const used of [150,300,450,600,750]) {
    assert.ok(await touchOwnerDevice(db,secret,pilot,kept,at+used*day),'day '+used);
    assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,kept,at+used*day),at+used*day+OWNER_DEVICE_IDLE_MS);
  }
  assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,kept,at+750*day+OWNER_DEVICE_IDLE_MS),null,'180 days after the last use');
  const idle=await signIn();
  assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,idle,at+OWNER_DEVICE_IDLE_MS-1));
  assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,idle,at+OWNER_DEVICE_IDLE_MS),null,'180 days without use');

  const changes=[
    ["UPDATE user SET email='owner-new@example.test' WHERE id=?",owner],
    ["UPDATE user SET role='learner' WHERE id=?",owner],
    ["UPDATE learner_settings SET role='child' WHERE user_id=?",owner],
    ["INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES('"+other+"',?,'"+other+"','t')",owner],
  ];
  for (const [sql,id] of changes) {
    const device=await signIn();
    assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,device,at+1));
    db.sqlite.prepare(sql).run(id);
    assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,device,at+1),null,sql);
    assert.equal(db.sqlite.prepare('SELECT enrolled_at FROM speaking_owner_enrollments WHERE learner_id=?').get(owner).enrolled_at,null,sql);
  }
  // Changing back does not bring a sign-in back.
  db.sqlite.prepare("UPDATE user SET email=?,role='admin' WHERE id=?").run(ownerAddress,owner);
  db.sqlite.prepare("UPDATE learner_settings SET role='adult' WHERE user_id=?").run(owner);
  db.sqlite.prepare('DELETE FROM guardians').run();
  assert.equal(deviceRows(db).filter(row=>row.revoked_at===null && row.expires_at>at+1).length,0);
  // An unrelated profile's change touches nothing.
  const device=await signIn();
  db.sqlite.prepare("UPDATE user SET email='someone@example.test' WHERE id=?").run(other);
  assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,device,at+1));
});

test('no browser count: every open sign-in stays; only ended or expired rows are cleaned up',async t=>{
  const db=setup(t);
  const pilot=ownerPilot(runtime.env);
  const at=Date.now();
  const generation=await enrolled(db,pilot,at);
  const signIn=async now=>OWNER_DEVICE_COOKIE+'='+(await rememberOwnerDevice(db,secret,pilot,null,true,generation,now)).split(';')[0].split('=')[1];
  const devices=[];
  for (let i=0;i<6;i++) devices.push(await signIn(at+i));
  for (const device of devices) assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,device,at+10),'six browsers all stay signed in');
  // One ended by hand, one left unused past its idle expiry while another keeps being used.
  db.sqlite.prepare('UPDATE speaking_owner_devices SET revoked_at=? WHERE rowid=(SELECT min(rowid) FROM speaking_owner_devices)').run(at+20);
  const later=at+OWNER_DEVICE_IDLE_MS+100;
  for (const device of devices.slice(2)) assert.ok(await touchOwnerDevice(db,secret,pilot,device,at+OWNER_DEVICE_IDLE_MS-1));
  assert.equal(deviceRows(db).length,6);
  const fresh=await signIn(later);
  assert.equal(deviceRows(db).length,5,'the ended and the expired row are deleted');
  for (const device of [...devices.slice(2),fresh]) assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,device,later+1),'active browsers are kept');
  for (const device of devices.slice(0,2)) assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,device,later+1),null);
});
