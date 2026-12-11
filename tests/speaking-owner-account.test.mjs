// "Xác minh một lần cho mọi máy": account-level enrollment plus a personal sign-in per browser for the owner-only
// Speaking pilot, through the real routes. Synthetic identities; the mail provider is a mocked fetch, the Durable
// Object is a stub, and nothing leaves the process.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {memoryDb} from './d1-adapter.mjs';
import {OWNER_CONSENT_VERSION,ownerConsentHash} from '../lib/speaking/owner-consent-notice.ts';
import {HOUSE_COOKIE,PROFILE_COOKIE,signValue} from '../lib/household.ts';
import {OWNER_COOKIE,ownerPilot,ownerPermitHash} from '../lib/speaking/owner.ts';
import {OWNER_DEVICE_COOKIE,signOutOwnerEverywhere} from '../lib/speaking/owner-device.ts';

const runtime = globalThis.ownerAccountFixture = {env:{},headers:new Headers()};
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.ownerAccountFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.ownerAccountFixture.headers',context);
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
const callsRoute = await import('../app/api/speaking/calls/route.ts');
hooks.deregister();

const owner='usr_owner_synthetic';
const other='prf_0123456789abcdef0123';
const secondAccount='usr_second_account';
const ownerSubject='sub_cccccccccccccccccccc';
const secret='s'.repeat(40);
const origin='https://hub.example.test';
const day=86_400_000;
const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const env={
  APP_ENV:'production',ENVIRONMENT:'production',APP_ORIGIN:origin,
  HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:owner+','+other,PROFILE_COOKIE_SECRET:secret,
  HOUSEHOLD_LIMITER:{async limit(){return {success:true};}},
  RESEND_API_KEY:'synthetic-mail-key',EMAIL_FROM:'Learning Hub <no-reply@example.test>',
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-shared-fixture',SPEAKING_ENABLED:'false',
  SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_PROFILE_ID:owner,SPEAKING_OWNER_ACCOUNT_ID:owner,SPEAKING_OWNER_SUBJECT_ID:ownerSubject,
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'3',
};

function setEnv(values) {
  for (const key of Object.keys(runtime.env)) delete runtime.env[key];
  Object.assign(runtime.env,values);
}

function setup(t) {
  const db=memoryDb({through:'0055'});
  t.after(()=>db.sqlite.close());
  const user=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,?,?,'active',1)");
  user.run(owner,'Synthetic owner','owner@example.test',1,'admin');
  user.run(other,'Synthetic adult','profile+'+other+'@local.invalid',0,'learner');
  user.run(secondAccount,'Synthetic second account','second@example.test',1,'learner');
  const settings=db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')");
  settings.run(owner);settings.run(other);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ tiếng Đức thử','skill','active','language','de-DE',?,'t','t')`).run(ownerSubject,owner,owner);
  const ended=[];
  const room={idFromName:name=>name,get:()=>({fetch:async(_url,init)=>{
    const body=JSON.parse(init.body);
    if (body.action==='end') ended.push(body.id);
    const now=Date.now();
    return Response.json({id:body.id,phase:body.action==='connect' ? 'active' : 'closed',generation:1,startedAt:now,deadlineAt:now+300_000,serverNow:now,
      ...(body.action==='connect' && {answer:'synthetic-sdp'})});
  }})};
  setEnv({...env,DB:db,SPEAKING_ROOM:room});
  return {db,ended};
}

/** A browser: its own household session, chosen profile and whatever cookies the server set. */
async function browser(profile,house) {
  const jar=new Map([
    // A distinct household session per browser (a numeric suffix keeps the expiry readable).
    [HOUSE_COOKIE,await signValue(secret,'house:'+(Date.now()+400*day)+'abcd'.indexOf(house))],
    [PROFILE_COOKIE,await signValue(secret,profile)],
  ]);
  const header=()=>[...jar].filter(([,v])=>v).map(([k,v])=>k+'='+encodeURIComponent(v)).join('; ');
  const call=async(route,path,method,body)=>{
    runtime.headers=new Headers({cookie:header()});
    const response=await route[method](new Request(origin+path,{method,headers:{cookie:header(),origin,'content-type':'application/json'},
      ...(body ? {body:JSON.stringify(body)} : {})}));
    for (const line of response.headers.getSetCookie()) {
      const [pair]=line.split(';');
      const at=pair.indexOf('=');
      jar.set(pair.slice(0,at),decodeURIComponent(pair.slice(at+1)));
    }
    return response;
  };
  return {
    jar,header,
    post:body=>call(ownerRoute,'/api/speaking/owner','POST',body),
    resume:()=>call(ownerRoute,'/api/speaking/owner','POST',{action:'resume'}),
    state:async()=>{const reply=await call(ownerRoute,'/api/speaking/owner','GET');return reply.status===200 ? reply.json() : reply.status;},
    select:id=>call(profilesRoute,'/api/profiles','POST',{action:'select',id}),
    start:()=>call(callsRoute,'/api/speaking/calls','POST',{requestId:crypto.randomUUID(),subjectId:ownerSubject,assignmentId:null,
      consentVersion:2,ownerConsent:{microphone:true,retention:'openai-standard-30d'},offer}),
  };
}

function mailbox(t) {
  const sent=[];
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const url=String(input instanceof Request ? input.url : input);
    if (url!=='https://api.resend.com/emails') throw new Error('unexpected network call to '+url);
    sent.push(JSON.parse(init.body));
    return Response.json({id:'synthetic'});
  });
  return {sent,code:()=>/Mã mở bài Nói: (\d{6})/.exec(sent.at(-1).text)[1]};
}
function quietLogs(t) { if (process.env.LOUD) return;
  for (const level of ['log','warn','error','info']) t.mock.method(console,level,()=>{});
}
/** Signs this browser in with an explicit Send and the e-mailed code; private is the explicit box. */
async function signIn(me,mail,remember=true) {
  const sent=await me.post({action:'send'});
  assert.equal(sent.status,200,JSON.stringify(await sent.clone().json()));
  const reply=await me.post({action:'verify',code:mail.code(),remember});
  assert.equal(reply.status,200,JSON.stringify(await reply.clone().json()));
  // Speaking switched on in Settings: account-wide and idempotent, so a second browser changes nothing.
  assert.equal((await me.post({action:'consent',version:OWNER_CONSENT_VERSION,hash:await ownerConsentHash()})).status,200);
  return reply;
}
const enrollments=db=>db.sqlite.prepare('SELECT * FROM speaking_owner_enrollments').all();
const permitFor=(db,me)=>ownerPermitHash(db,me.header(),secret,ownerPilot(runtime.env),owner);

test('one enrollment for the account; each signed-in browser starts calls for months without another code',async t=>{
  const {db}=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,11,9)});
  const phone=await browser(owner,'a');
  const state=await phone.state();
  assert.deepEqual([state.enrolled,state.remembered,state.steppedUp],[false,false,false]);
  assert.equal(mail.sent.length,0,'nothing is sent before an explicit Send');
  await signIn(phone,mail);
  const laptop=await browser(owner,'b');
  t.mock.timers.setTime(Date.now()+61_000);
  await signIn(laptop,mail);
  assert.equal(mail.sent.length,2,'one code per browser sign-in');
  const [enrolled]=enrollments(db);
  assert.deepEqual([enrolled.account_id,enrolled.learner_id,enrolled.subject_id,enrolled.project_id,enrolled.generation],
    [owner,owner,ownerSubject,'proj_SyntheticFixture01',1],'the second browser joins the same enrollment');

  // 45 and then 200 days later (each used in between): both browsers renew the short permit without a code.
  for (const later of [45,200]) {
    t.mock.timers.setTime(Date.now()+(later===45 ? 45 : 155)*day);
    for (const me of [phone,laptop]) {
      me.jar.delete(OWNER_COOKIE);
      assert.equal((await me.start()).status,403,'no permit yet: the call waits for the sign-in to renew it');
      const resumed=await me.resume();
      assert.equal(resumed.status,200,'day '+later);
      assert.equal((await resumed.json()).expiresInSeconds,900,'still the short permit');
      const started=await me.start();
      assert.equal(started.status,200,'a call starts after consent and Start, day '+later);
      const {id}=await started.json();
      db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
    }
  }
  assert.equal(mail.sent.length,2,'no further e-mail');
});

test('another family member selecting the profile, a wrong account and a lost sign-in get nothing',async t=>{
  const {db}=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const phone=await browser(owner,'a');
  await signIn(phone,mail);
  const token=phone.jar.get(OWNER_DEVICE_COOKIE);

  // A family member's own browser, with the owner profile chosen in the shared picker: no sign-in, no permit.
  const family=await browser(other,'c');
  assert.equal((await family.select(owner)).status,200);
  assert.deepEqual([(await family.state()).enrolled,(await family.state()).remembered],[true,false],'enrollment alone opens nothing');
  assert.equal((await family.resume()).status,403);
  const refused=await family.start();
  assert.equal(refused.status,403);
  assert.equal((await refused.json()).code,'owner_step_up');
  assert.equal(await permitFor(db,family),null);
  // Another profile carrying the owner's sign-in cookie gets the unconfigured answer.
  const otherProfile=await browser(other,'d');
  otherProfile.jar.set(OWNER_DEVICE_COOKIE,token);
  assert.equal((await otherProfile.resume()).status,404);

  // The pilot is reconfigured to a different verified account: the old sign-in does not carry over.
  setEnv({...runtime.env,SPEAKING_OWNER_ACCOUNT_ID:secondAccount});
  phone.jar.delete(OWNER_COOKIE);
  assert.equal((await phone.resume()).status,403,'sign-in made for another account');
  assert.equal((await phone.state()).enrolled,false);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+61_000});
  await signIn(phone,mail);
  assert.equal(mail.sent.at(-1).to,'second@example.test','the code goes only to the configured account');
  assert.equal(enrollments(db)[0].generation,2,'a new account starts a new generation');
  // Back to the first account: sign-ins of the other generation stay dead.
  setEnv({...runtime.env,SPEAKING_OWNER_ACCOUNT_ID:owner});
  phone.jar.delete(OWNER_COOKIE);
  assert.equal((await phone.resume()).status,403);
});

test('"Đăng xuất trên mọi máy" needs this browser\'s own permit and ends the enrollment, every sign-in, permit and call',async t=>{
  const {db,ended}=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const phone=await browser(owner,'a');
  await signIn(phone,mail);
  const laptop=await browser(owner,'b');
  t.mock.timers.enable({apis:['Date'],now:Date.now()+61_000});
  await signIn(laptop,mail);
  const call=await laptop.start();
  assert.equal(call.status,200);
  const {id}=await call.json();

  // Only the family profile choice: refused, nothing changes.
  const family=await browser(owner,'c');
  assert.equal((await family.post({action:'sign-out-everywhere'})).status,403);
  phone.jar.delete(OWNER_COOKIE);
  assert.equal((await phone.post({action:'sign-out-everywhere'})).status,403,'a signed-in browser renews its permit first');
  assert.equal(enrollments(db)[0].enrolled_at!==null,true);

  assert.equal((await phone.resume()).status,200);
  const done=await phone.post({action:'sign-out-everywhere'});
  assert.equal(done.status,200);
  assert.deepEqual(await done.json(),{steppedUp:false,remembered:false,enrolled:false});
  assert.deepEqual(ended,[id],'the open owner call is told to end');
  assert.equal(enrollments(db)[0].enrolled_at,null);
  assert.ok(db.sqlite.prepare('SELECT * FROM speaking_owner_devices').all().every(row=>row.revoked_at));
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_owner_permits').get().n,0);
  assert.equal(await permitFor(db,laptop),null,'the other browser\'s permit is gone too');
  laptop.jar.delete(OWNER_COOKIE);
  assert.equal((await laptop.resume()).status,403);
  assert.equal((await laptop.start()).status,403);

  // The next sign-in needs a fresh code and starts a new generation; old cookies stay dead.
  const old=laptop.jar.get(OWNER_DEVICE_COOKIE);
  t.mock.timers.setTime(Date.now()+61_000);
  await signIn(laptop,mail);
  assert.equal(enrollments(db)[0].generation,2);
  phone.jar.set(OWNER_DEVICE_COOKIE,old);
  assert.equal((await phone.resume()).status,403);
});

test('a sign-out or eligibility change that lands mid-request leaves no permit or sign-in behind',async t=>{
  const {db}=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const pilot=ownerPilot(runtime.env);
  const phone=await browser(owner,'a');
  await signIn(phone,mail);
  phone.jar.delete(OWNER_COOKIE);

  // Run a side effect right before the first statement that matches, as if another request landed there.
  const prepare=db.prepare.bind(db);
  let pending=null;
  db.prepare=sql=>{
    if (pending && sql.includes(pending.marker)) {
      const effect=pending.effect;
      pending=null;
      const statement=prepare(sql);
      return {bind:(...values)=>{
        const bound=statement.bind(...values);
        return {...bound,first:async()=>{await effect();return bound.first();},run:async()=>{await effect();return bound.run();}};
      }};
    }
    return prepare(sql);
  };
  t.after(()=>{db.prepare=prepare;});

  // Renewing: sign-out everywhere lands after the sign-in was checked, before the permit is written.
  pending={marker:'INSERT INTO speaking_owner_permits',effect:()=>signOutOwnerEverywhere(db,pilot)};
  const resumed=await phone.resume();
  assert.equal(resumed.status,409);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_owner_permits').get().n,0);
  assert.equal(await permitFor(db,phone),null);

  // Signing in: the owner gets a guardian link after the code was accepted, before this browser's sign-in is written.
  const laptop=await browser(owner,'b');
  t.mock.timers.enable({apis:['Date'],now:Date.now()+61_000});
  assert.equal((await laptop.post({action:'send'})).status,200);
  pending={marker:'INSERT INTO speaking_owner_devices',effect:async()=>{
    db.sqlite.prepare(`INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES('${other}',?,'${other}','t')`).run(owner);
  }};
  const verified=await laptop.post({action:'verify',code:mail.code(),remember:true});
  assert.equal(verified.status,409);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_owner_devices WHERE revoked_at IS NULL').get().n,0);
  assert.equal(laptop.jar.get(OWNER_DEVICE_COOKIE),undefined,'no sign-in cookie was set');
});

test('a code e-mailed before "Đăng xuất trên mọi máy" or an eligibility change can never enroll or sign in',async t=>{
  const {db}=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,11,9)});
  const phone=await browser(owner,'a');
  await signIn(phone,mail);
  const counts=()=>({
    enrolled:enrollments(db)[0].enrolled_at!==null,
    signIns:db.sqlite.prepare('SELECT count(*) AS n FROM speaking_owner_devices WHERE revoked_at IS NULL').get().n,
    permits:db.sqlite.prepare('SELECT count(*) AS n FROM speaking_owner_permits').get().n,
  });

  // A second browser asks for a code; the owner then signs out everywhere from the phone.
  const laptop=await browser(owner,'b');
  t.mock.timers.setTime(Date.now()+61_000);
  assert.equal((await laptop.post({action:'send'})).status,200);
  const early=mail.code();
  assert.equal((await phone.post({action:'sign-out-everywhere'})).status,200);
  assert.deepEqual(counts(),{enrolled:false,signIns:0,permits:0});
  const stale=await laptop.post({action:'verify',code:early,remember:true});
  assert.equal(stale.status,403,'the earlier code is outdated');
  assert.deepEqual(counts(),{enrolled:false,signIns:0,permits:0},'nothing was re-enrolled');
  assert.equal(laptop.jar.get(OWNER_DEVICE_COOKIE),undefined);

  // Same with an eligibility change that is later undone: the code sent before it stays dead.
  t.mock.timers.setTime(Date.now()+61_000);
  assert.equal((await laptop.post({action:'send'})).status,200);
  const beforeChange=mail.code();
  db.sqlite.prepare(`INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES('${other}',?,'${other}','t')`).run(owner);
  db.sqlite.prepare('DELETE FROM guardians').run();
  assert.equal((await laptop.post({action:'verify',code:beforeChange,remember:true})).status,403);
  assert.deepEqual(counts(),{enrolled:false,signIns:0,permits:0});

  // A code sent after the change enrolls normally, under the new generation.
  t.mock.timers.setTime(Date.now()+61_000);
  const generationBefore=enrollments(db)[0].generation;
  await signIn(laptop,mail);
  assert.deepEqual(counts(),{enrolled:true,signIns:1,permits:1});
  assert.equal(enrollments(db)[0].generation,generationBefore);
});

test('a sign-out landing between code consumption and enrollment leaves no enrollment, permit or sign-in',async t=>{
  const {db}=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const pilot=ownerPilot(runtime.env);
  const phone=await browser(owner,'a');
  assert.equal((await phone.post({action:'send'})).status,200);
  const prepare=db.prepare.bind(db);
  let armed=true;
  db.prepare=sql=>{
    if (armed && sql.includes('UPDATE speaking_owner_enrollments SET enrolled_at')) {
      armed=false;
      const statement=prepare(sql);
      return {bind:(...values)=>{
        const bound=statement.bind(...values);
        return {...bound,first:async()=>{await signOutOwnerEverywhere(db,pilot);return bound.first();}};
      }};
    }
    return prepare(sql);
  };
  t.after(()=>{db.prepare=prepare;});
  const reply=await phone.post({action:'verify',code:mail.code(),remember:true});
  assert.equal(reply.status,409);
  assert.equal(armed,false,'the race point was reached');
  assert.equal(enrollments(db)[0].enrolled_at,null);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_owner_permits').get().n,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_owner_devices WHERE revoked_at IS NULL').get().n,0);
  assert.equal(phone.jar.get(OWNER_COOKIE),undefined);
  assert.equal(phone.jar.get(OWNER_DEVICE_COOKIE),undefined);
});

const consents=db=>db.sqlite.prepare('SELECT revision,action,reason,notice_version AS version FROM speaking_owner_consents ORDER BY revision').all().map(row=>({...row}));
const agree=async me=>me.post({action:'consent',version:OWNER_CONSENT_VERSION,hash:await ownerConsentHash()});

test('Settings consent: only the signed-in person can switch Speaking on, anyone on the profile can switch it off',async t=>{
  const {db,ended}=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,11,9)});
  const phone=await browser(owner,'a');
  // Signed in on this browser, Speaking not yet switched on: Start is refused with the setup code, no provider call.
  assert.equal((await phone.post({action:'send'})).status,200);
  assert.equal((await phone.post({action:'verify',code:mail.code(),remember:true})).status,200);
  assert.deepEqual((await phone.state()).consent,{granted:false,grantedAt:null,changed:false,endedBy:null});
  const early=await phone.start();
  assert.equal(early.status,403);
  assert.equal((await early.json()).code,'owner_setup');

  // The profile choice alone cannot agree, and a notice the server no longer shows cannot be agreed to.
  const family=await browser(owner,'c');
  assert.equal((await agree(family)).status,403);
  assert.equal((await phone.post({action:'consent',version:OWNER_CONSENT_VERSION,hash:'0'.repeat(64)})).status,409);
  assert.equal((await phone.post({action:'consent',version:'speaking-owner-consent-v0',hash:await ownerConsentHash()})).status,400);
  assert.deepEqual(consents(db),[]);

  // Agreeing twice (double tap, second tab) keeps a single grant.
  assert.equal((await agree(phone)).status,200);
  assert.equal((await agree(phone)).status,200);
  assert.deepEqual(consents(db),[{revision:1,action:'grant',reason:'person',version:OWNER_CONSENT_VERSION}]);
  const row=db.sqlite.prepare('SELECT * FROM speaking_owner_consents').get();
  assert.deepEqual([row.learner_id,row.account_id,row.subject_id,row.project_id,row.purpose,row.notice_hash],
    [owner,owner,ownerSubject,'proj_SyntheticFixture01','speaking-owner-call',await ownerConsentHash()]);
  assert.equal((await phone.state()).consent.granted,true);
  const call=await phone.start();
  assert.equal(call.status,200);
  const {id}=await call.json();

  // "Tắt Bài Nói" from the shared profile ends the open call; a repeated tap adds nothing.
  const off=await family.post({action:'withdraw-consent'});
  assert.equal(off.status,200);
  assert.equal((await off.json()).consent.granted,false);
  assert.deepEqual(ended,[id]);
  assert.equal((await family.post({action:'withdraw-consent'})).status,200);
  assert.deepEqual(consents(db).map(c=>c.action),['grant','withdraw']);
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  const after=await phone.start();
  assert.equal(after.status,403);
  assert.equal((await after.json()).code,'owner_setup','the permit survives but consent is gone');

  // Switching it on again is a new, explicit revision.
  assert.equal((await agree(phone)).status,200);
  assert.deepEqual(consents(db).map(c=>c.revision),[1,2,3]);
  assert.equal((await phone.start()).status,200);
});

test('a changed notice or scope needs a new grant; eligibility changes end it without re-granting',async t=>{
  const {db}=setup(t);
  const mail=mailbox(t);
  quietLogs(t);
  const phone=await browser(owner,'a');
  await signIn(phone,mail);
  // Simulate the notice text changing after the grant (the stored hash no longer matches the shown text).
  db.sqlite.prepare("UPDATE speaking_owner_consents SET notice_hash=? WHERE revision=1").run('f'.repeat(64));
  assert.deepEqual((await phone.state()).consent,{granted:false,grantedAt:null,changed:true,endedBy:null});
  assert.equal((await (await phone.start()).json()).code,'owner_setup');
  assert.equal((await agree(phone)).status,200);
  assert.equal((await phone.state()).consent.granted,true);

  // A different notebook in the pilot binding is another scope.
  setEnv({...runtime.env,SPEAKING_OWNER_SUBJECT_ID:'sub_dddddddddddddddddddd'});
  assert.equal((await phone.state()).consent.changed,true);
  setEnv({...runtime.env,SPEAKING_OWNER_SUBJECT_ID:ownerSubject});
  assert.equal((await phone.state()).consent.granted,true);

  // A guardian link (even if removed again) ends the grant for good; nothing re-grants it.
  db.sqlite.prepare(`INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES('${other}',?,'${other}','t')`).run(owner);
  db.sqlite.prepare('DELETE FROM guardians').run();
  assert.deepEqual(consents(db).at(-1),{revision:3,action:'withdraw',reason:'eligibility',version:OWNER_CONSENT_VERSION});
  const state=await phone.state();
  assert.equal(state.consent.endedBy,'eligibility');
  // Role and e-mail changes behave the same once agreed again.
  t.mock.timers.enable({apis:['Date'],now:Date.now()+61_000});
  await signIn(phone,mail);
  for (const sql of ["UPDATE learner_settings SET role='child' WHERE user_id=?","UPDATE user SET email='owner2@example.test' WHERE id=?"]) {
    db.sqlite.prepare(sql).run(owner);
    assert.equal(consents(db).at(-1).reason,'eligibility',sql);
    db.sqlite.prepare(sql.includes('role') ? "UPDATE learner_settings SET role='adult' WHERE user_id=?" : "UPDATE user SET email='owner@example.test' WHERE id=?").run(owner);
    t.mock.timers.setTime(Date.now()+61_000);
    await signIn(phone,mail);
  }
});
